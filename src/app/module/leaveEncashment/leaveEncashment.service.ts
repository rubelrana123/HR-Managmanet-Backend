/**
 * Leave encashment process (spec LV-7): unused paid leave turned into money. Encashed days are taken
 * off that leave year's balance. The amount is filled now for a fixed-amount policy; for GROSS / BASIC
 * it stays empty until payroll exists (salary ÷ policy divisor × days).
 */
import status from "http-status";
import { Prisma } from "../../../generated/prisma/client";
import { EncashmentBasis } from "../../../generated/prisma/enums";
import AppError from "../../errorHelpers/AppError";
import { IRequestUser } from "../../interfaces/requestUser.interface";
import { prisma } from "../../lib/prisma";
import { employeeAccess } from "../../utils/employeeAccess";
import { tenantUtils } from "../../utils/tenant";
import { leaveCalendar } from "../leave/leave.calendar";
import { LeavePolicyService } from "../leavePolicy/leavePolicy.service";
import { ICreateEncashmentPayload, IEncashmentPreviewQuery, IEncashmentQuery } from "./leaveEncashment.validation";

const employeeBrief = {
    id: true,
    employeeCode: true,
    firstName: true,
    lastName: true,
    branch: { select: { id: true, name: true } },
    department: { select: { id: true, name: true } },
    designation: { select: { id: true, name: true } },
} satisfies Prisma.EmployeeSelect;

const include = {
    employee: { select: employeeBrief },
    leaveType: { select: { id: true, name: true, code: true } },
} satisfies Prisma.LeaveEncashmentInclude;

/** Decimal → number for JSON. */
const serialize = <T extends { amount: Prisma.Decimal | null }>(row: T) => ({ ...row, amount: row.amount === null ? null : Number(row.amount) });

const findEmployee = async (user: IRequestUser, employeeId: string) => {
    const employee = await prisma.employee.findFirst({
        where: { id: employeeId, ...employeeAccess.employeeScope(user), isDeleted: false },
        select: { id: true, companyId: true, leaveGroupId: true },
    })
    if (!employee) throw new AppError(status.NOT_FOUND, "Employee not found");
    return employee;
}

/**
 * How many days of each eligible type an employee can encash now:
 * remaining − days to keep, capped by what's left of the yearly encashment limit.
 */
const getEncashable = async (user: IRequestUser, query: IEncashmentPreviewQuery) =>
    calculateEncashable(await findEmployee(user, query.employeeId), query.year, prisma);

const calculateEncashable = async (
    employee: Awaited<ReturnType<typeof findEmployee>>,
    year: number | undefined,
    db: Prisma.TransactionClient,
) => {
    const [policy, leaveYear] = await Promise.all([
        LeavePolicyService.readEncashmentPolicy(employee.companyId, db),
        leaveCalendar.resolveLeaveYear(employee.companyId, year, db),
    ]);

    const balances = policy.leaveTypeIds.length
        ? await leaveCalendar.computeBalances(employee, leaveYear, policy.leaveTypeIds, db)
        : [];

    const types = balances.map((b) => {
        const byBalance = Math.max(0, (b.remaining ?? 0) - policy.minBalanceToKeep);
        const byLimit = policy.maxDaysPerYear === null ? Infinity : Math.max(0, policy.maxDaysPerYear - b.encashed);
        // half-day steps
        const encashable = Math.floor(Math.min(byBalance, byLimit) * 2) / 2;
        return { leaveType: b.leaveType, remaining: b.remaining, encashed: b.encashed, encashable };
    })

    return { policy, leaveYear, types };
}

const createEncashment = async (payload: ICreateEncashmentPayload, user: IRequestUser) => {
    const employee = await findEmployee(user, payload.employeeId);
    return leaveCalendar.withEmployeeLock(employee.id, async (tx) => {
        const { idempotencyKey } = payload;
        if (idempotencyKey) {
            const existing = await tx.leaveEncashment.findUnique({
                where: { employeeId_idempotencyKey: { employeeId: employee.id, idempotencyKey } },
                include,
            });
            if (existing) {
                if (existing.createdById !== user.userId || existing.leaveTypeId !== payload.leaveTypeId
                    || existing.days !== payload.days || (payload.year !== undefined && existing.year !== payload.year)
                    || existing.salaryMonth !== (payload.salaryMonth ?? null) || existing.remarks !== (payload.remarks ?? null)) {
                    throw new AppError(status.CONFLICT, "This submission key belongs to a different encashment.");
                }
                return serialize(existing);
            }
        }

        const preview = await calculateEncashable(employee, payload.year, tx);
        const { policy, leaveYear } = preview;

        if (!policy.isEnabled) throw new AppError(status.BAD_REQUEST, "Leave encashment is turned off in the encashment policy");
        leaveCalendar.assertLeaveYearOpen(leaveYear);

        const type = preview.types.find((t) => t.leaveType.id === payload.leaveTypeId);
        if (!type) throw new AppError(status.BAD_REQUEST, "This leave type can't be encashed under the encashment policy");
        if (payload.days > type.encashable) {
            throw new AppError(status.BAD_REQUEST, `At most ${type.encashable} day(s) of ${type.leaveType.name} can be encashed now`);
        }

        const amount = policy.basis === EncashmentBasis.FIXED && policy.fixedAmountPerDay !== null
            ? Math.round(payload.days * policy.fixedAmountPerDay * 100) / 100
            : null;

        const row = await tx.leaveEncashment.create({
            data: {
                idempotencyKey,
                companyId: employee.companyId,
                employeeId: employee.id,
                leaveTypeId: payload.leaveTypeId,
                year: leaveYear.key,
                days: payload.days,
                amount,
                salaryMonth: payload.salaryMonth ?? null,
                remarks: payload.remarks ?? null,
                createdById: user.userId,
            },
            include,
        })
        return serialize(row);
    });
}

const getEncashments = async (user: IRequestUser, query: IEncashmentQuery) => {
    const rows = await prisma.leaveEncashment.findMany({
        where: {
            ...tenantUtils.companyScope(user, query.companyId),
            ...(query.year && { year: query.year }),
            ...(query.employeeId && { employeeId: query.employeeId }),
        },
        include,
        orderBy: [{ createdAt: "desc" }],
    })
    return rows.map(serialize);
}

/** Undo a mistaken entry while its leave year is open (the days return to the balance). */
const deleteEncashment = async (id: string, user: IRequestUser) => {
    const row = await prisma.leaveEncashment.findFirst({ where: { id, ...tenantUtils.companyScope(user) } });
    if (!row) throw new AppError(status.NOT_FOUND, "Encashment not found");
    leaveCalendar.assertLeaveYearOpen(await leaveCalendar.leaveYearByKey(row.companyId, row.year));

    await prisma.leaveEncashment.delete({ where: { id } });
    return { message: "Encashment deleted" };
}

export const LeaveEncashmentService = {
    getEncashable,
    createEncashment,
    getEncashments,
    deleteEncashment,
}
