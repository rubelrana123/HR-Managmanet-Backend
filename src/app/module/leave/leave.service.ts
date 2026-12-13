/**
 * Leave applications (spec LV-1, LV-6, 5.4).
 *
 * - Day count skips holidays and policy weekends; a half day counts 0.5.
 * - Balance per leave year (see leave.calendar.ts): entitlement from the balance override, the
 *   employee's leave group or the type's yearly days, plus carried and adjusted, minus taken,
 *   pending and encashed. Unpaid leave types have no balance limit.
 * - The company's leave process policy decides half days, overlaps, negative balance, the longest
 *   application, back-dating, notice and auto-approval of HR entries (defaults = previous rules).
 * - Approving recomputes the employee's daily attendance for the past / current days of the
 *   leave, so the flags become L / LFH / LSH. Future days pick the flag up when they are processed.
 */
import status from "http-status";
import { Prisma } from "../../../generated/prisma/client";
import { DayType, JobStatus, LeaveDayType, RequestStatus } from "../../../generated/prisma/enums";
import AppError from "../../errorHelpers/AppError";
import { IRequestUser } from "../../interfaces/requestUser.interface";
import { prisma } from "../../lib/prisma";
import { dateTimeUtils } from "../../utils/dateTime";
import { permissionScope } from "../../utils/permissions";
import { employeeAccess } from "../../utils/employeeAccess";
import { paginationUtils } from "../../utils/pagination";
import { IN_SERVICE_STATUSES, attendanceEngine } from "../attendance/attendance.engine";
import { ACTIVE_LEAVE_STATUSES, ILeaveYear, leaveCalendar } from "./leave.calendar";
import {
    IApplyLeavePayload,
    IBalanceQuery,
    IDecideLeavePayload,
    ILeavePreviewQuery,
    ILeaveQuery,
    IMyLeaveQuery,
    IUpsertLeaveBalancePayload,
} from "./leave.interface";

const ACTIVE_STATUSES = ACTIVE_LEAVE_STATUSES;

const employeeBrief = {
    id: true,
    employeeCode: true,
    firstName: true,
    lastName: true,
    department: { select: { id: true, name: true } },
    designation: { select: { id: true, name: true } },
} satisfies Prisma.EmployeeSelect;

const leaveTypeBrief = { id: true, name: true, code: true, isUnpaid: true } satisfies Prisma.LeaveTypeSelect;

type LeaveEmployee = {
    id: string;
    companyId: string;
    branchId: string | null;
    departmentId: string | null;
    joinDate: Date;
    separationDate: Date | null;
    leaveGroupId?: string | null;
};

/** Applications whose start date falls in a leave year. */
const leaveYearRange = (leaveYear: ILeaveYear) => ({
    gte: dateTimeUtils.toDbDate(leaveYear.from),
    lte: dateTimeUtils.toDbDate(leaveYear.to),
});

// ───────────── balances ─────────────

/** Balance of every (or the given) leave type of an employee for a leave year (by key). */
const computeBalances = async (employee: { id: string; companyId: string; leaveGroupId?: string | null }, year: number, leaveTypeIds?: string[]) =>
    leaveCalendar.computeBalances(employee, await leaveCalendar.leaveYearByKey(employee.companyId, year), leaveTypeIds);

// ───────────── planning (shared by preview, apply and approve) ─────────────

interface IPlanOptions {
    // re-validating a pending application on approval: skip it in the overlap check
    // and omit it from pending days only in the bucket that originally included it
    existing?: { id: string };
    requireActiveType?: boolean; // new applications need an active type
    // new / edited applications only: back-dating and notice limits (not re-checked on approval)
    checkTiming?: boolean;
    // HR / admin entering leave for someone else: notice period doesn't apply
    byManager?: boolean;
}

/** Validate a leave request and work out its day count, without saving anything. */
const planLeave = async (employee: LeaveEmployee, input: ILeavePreviewQuery, options: IPlanOptions = {}, db: Prisma.TransactionClient = prisma) => {
    const { fromDate, toDate } = input;
    const dayType = input.dayType ?? LeaveDayType.FULL;
    const isHalfDay = dayType !== LeaveDayType.FULL;

    if (isHalfDay && fromDate !== toDate) {
        throw new AppError(status.BAD_REQUEST, "Half-day leave must start and end on the same day");
    }

    const [policy, leaveYear] = await Promise.all([
        leaveCalendar.getProcessPolicy(employee.companyId, db),
        leaveCalendar.leaveYearForDate(employee.companyId, fromDate, db),
    ]);

    if (toDate > leaveYear.to) {
        throw new AppError(
            status.BAD_REQUEST,
            `Leave cannot span two leave years (${leaveYear.name} ends on ${leaveYear.to}). Apply for each year separately.`,
        );
    }
    leaveCalendar.assertLeaveYearOpen(leaveYear);

    if (dateTimeUtils.diffInDays(fromDate, toDate) + 1 > policy.maxDaysPerApplication) {
        throw new AppError(status.BAD_REQUEST, `One application can cover at most ${policy.maxDaysPerApplication} days`);
    }

    if (options.checkTiming && (policy.maxBackdatedDays !== null || policy.minNoticeDays > 0)) {
        const today = await leaveCalendar.companyToday(employee.companyId, db);

        if (policy.maxBackdatedDays !== null && fromDate < dateTimeUtils.addDays(today, -policy.maxBackdatedDays)) {
            throw new AppError(status.BAD_REQUEST, `Leave can start at most ${policy.maxBackdatedDays} day(s) in the past`);
        }
        if (!options.byManager && policy.minNoticeDays > 0 && fromDate < dateTimeUtils.addDays(today, policy.minNoticeDays)) {
            throw new AppError(status.BAD_REQUEST, `Leave must be applied at least ${policy.minNoticeDays} day(s) in advance`);
        }
    }

    if (fromDate < dateTimeUtils.fromDbDate(employee.joinDate)) {
        throw new AppError(status.BAD_REQUEST, "Leave cannot start before the joining date");
    }

    if (employee.separationDate && toDate > dateTimeUtils.fromDbDate(employee.separationDate)) {
        throw new AppError(status.BAD_REQUEST, "Leave cannot end after the separation date");
    }

    const leaveType = await db.leaveType.findFirst({
        where: {
            id: input.leaveTypeId,
            companyId: employee.companyId,
            isDeleted: false,
            ...(options.requireActiveType && { isActive: true }),
        },
    })

    if (!leaveType) {
        throw new AppError(status.NOT_FOUND, "Leave type not found");
    }

    if (isHalfDay && !policy.allowHalfDay) {
        throw new AppError(status.BAD_REQUEST, "Half-day leave is not allowed");
    }
    if (isHalfDay && !leaveType.isHalfDayAllowed) {
        throw new AppError(status.BAD_REQUEST, `${leaveType.name} cannot be taken as a half day`);
    }

    // working days only: holidays and policy weekends inside the range are free
    const calendar = await attendanceEngine.loadCompanyCalendar(employee.companyId, fromDate, toDate, db);

    const days = dateTimeUtils.eachDate(fromDate, toDate).map((date) => {
        const holiday = attendanceEngine.pickHoliday(calendar.holidays, employee, date);
        if (holiday) return { date, counted: false, reason: `Holiday: ${holiday.description}` };

        const policy = attendanceEngine.pickPolicy(calendar.mappings, employee, date);
        const day = policy?.days.find((d) => d.weekday === dateTimeUtils.weekdayOf(date));
        if (day?.dayType === DayType.WEEKEND) return { date, counted: false, reason: "Weekend" };

        return { date, counted: true, reason: null };
    });

    const workingDays = days.filter((d) => d.counted).length;
    const dayCount = isHalfDay ? workingDays * 0.5 : workingDays;

    if (dayCount === 0) {
        throw new AppError(status.BAD_REQUEST, "The selected dates are all weekends or holidays");
    }

    // the employee's leave group may cap a single application of this type (working days)
    if (employee.leaveGroupId) {
        const groupType = await db.leaveGroupType.findUnique({
            where: { leaveGroupId_leaveTypeId: { leaveGroupId: employee.leaveGroupId, leaveTypeId: leaveType.id } },
            select: { maxDaysPerApplication: true },
        })
        if (groupType?.maxDaysPerApplication && dayCount > groupType.maxDaysPerApplication) {
            throw new AppError(status.BAD_REQUEST, `${leaveType.name} can be taken for at most ${groupType.maxDaysPerApplication} day(s) at a time`);
        }
    }

    // overlap with another pending / approved application (two different halves of one day are fine),
    // unless the policy allows several applications on the same day
    if (!policy.allowMultipleApplications) {
        const overlapping = await db.leaveApplication.findMany({
            where: {
                employeeId: employee.id,
                status: { in: ACTIVE_STATUSES },
                fromDate: { lte: dateTimeUtils.toDbDate(toDate) },
                toDate: { gte: dateTimeUtils.toDbDate(fromDate) },
                ...(options.existing && { id: { not: options.existing.id } }),
            },
        })

        const conflict = overlapping.find((o) =>
            !(isHalfDay && o.dayType !== LeaveDayType.FULL && o.dayType !== dayType));

        if (conflict) {
            throw new AppError(
                status.CONFLICT,
                `You already have a ${conflict.status.toLowerCase()} leave from ${dateTimeUtils.fromDbDate(conflict.fromDate)} to ${dateTimeUtils.fromDbDate(conflict.toDate)}`,
            );
        }
    }

    const [balance] = await leaveCalendar.computeBalances(employee, leaveYear, [leaveType.id], db, options.existing?.id);

    if (balance && balance.remaining !== null && !policy.allowNegativeBalance) {
        const available = balance.remaining;

        if (dayCount > available) {
            throw new AppError(
                status.BAD_REQUEST,
                `Not enough ${leaveType.name} balance: ${Math.max(0, available)} day(s) left, ${dayCount} requested`,
            );
        }
    }

    return { leaveType, fromDate, toDate, dayType, dayCount, days, balance, leaveYear };
}

// ───────────── employee (mobile app) ─────────────

const assertInService = (employee: { jobStatus: JobStatus }) => {
    if (!IN_SERVICE_STATUSES.includes(employee.jobStatus)) {
        throw new AppError(status.FORBIDDEN, "Only in-service employees can apply for leave");
    }
}

/** Apply screen: day count + balance for the chosen dates (same checks as applying). */
const previewLeave = async (user: IRequestUser, query: ILeavePreviewQuery) => {
    const employee = await employeeAccess.getApplicant(user, query.employeeId, "leave.applyFor");
    assertInService(employee);

    const existing = query.excludeId ? await findMyPending(query.excludeId, employee.id) : undefined;
    const byManager = employee.userId !== user.userId;
    return planLeave(employee, query, { requireActiveType: true, existing, checkTiming: true, byManager });
}

/** My own pending application (only pending ones can be edited). */
const findMyPending = async (id: string, employeeId: string, db: Prisma.TransactionClient = prisma) => {
    const leave = await db.leaveApplication.findFirst({ where: { id, employeeId }, select: { id: true, updatedAt: true, status: true } });

    if (!leave) throw new AppError(status.NOT_FOUND, "Leave application not found");
    if (leave.status !== RequestStatus.PENDING) {
        throw new AppError(status.BAD_REQUEST, `Only pending applications can be changed (this one is ${leave.status.toLowerCase()})`);
    }
    return leave;
}

/** Requester edits a pending application: same checks as applying, against the new dates / type. */
const updateMyLeave = async (id: string, user: IRequestUser, payload: IApplyLeavePayload) => {
    const employee = await employeeAccess.getEmployeeOfUser(user);
    assertInService(employee);

    return leaveCalendar.withEmployeeLock(employee.id, async (tx) => {
        const existing = await findMyPending(id, employee.id, tx);
        const plan = await planLeave(employee, payload, { requireActiveType: true, existing, checkTiming: true }, tx);

        // the status guard stops an edit racing with the approver's decision
        const { count } = await tx.leaveApplication.updateMany({
            where: { id, updatedAt: existing.updatedAt, employeeId: employee.id, status: RequestStatus.PENDING },
            data: {
                leaveTypeId: plan.leaveType.id,
                fromDate: dateTimeUtils.toDbDate(plan.fromDate),
                toDate: dateTimeUtils.toDbDate(plan.toDate),
                dayType: plan.dayType,
                dayCount: plan.dayCount,
                reason: payload.reason,
                updatedAt: new Date(Math.max(Date.now(), existing.updatedAt.getTime() + 1)),
            },
        })

        if (count === 0) {
            throw new AppError(status.CONFLICT, "This application was decided or cancelled in the meantime");
        }

        return tx.leaveApplication.findUniqueOrThrow({ where: { id }, include: { leaveType: { select: leaveTypeBrief } } });
    });
}

/**
 * Apply for yourself, or (HR / admin) for `payload.employeeId`. With the process policy's
 * "auto-approve HR entries", an application entered for someone else is approved at once.
 */
const applyLeave = async (user: IRequestUser, payload: IApplyLeavePayload) => {
    const employee = await employeeAccess.getApplicant(user, payload.employeeId, "leave.applyFor");
    assertInService(employee);

    const byManager = employee.userId !== user.userId;
    const created = await leaveCalendar.withEmployeeLock(employee.id, async (tx) => {
        const plan = await planLeave(employee, payload, { requireActiveType: true, checkTiming: true, byManager }, tx);
        const autoApprove = byManager && permissionScope(user, "leave.approve") === "COMPANY"
            && (await leaveCalendar.getProcessPolicy(employee.companyId, tx)).autoApproveAdminApplications;
        return tx.leaveApplication.create({
            data: {
                companyId: employee.companyId,
                employeeId: employee.id,
                leaveTypeId: plan.leaveType.id,
                fromDate: dateTimeUtils.toDbDate(plan.fromDate),
                toDate: dateTimeUtils.toDbDate(plan.toDate),
                dayType: plan.dayType,
                dayCount: plan.dayCount,
                reason: payload.reason,
                ...(autoApprove && {
                    status: RequestStatus.APPROVED,
                    actionAt: new Date(),
                    actionById: user.userId,
                    actionRemarks: "Approved on entry by HR",
                }),
            },
            include: { leaveType: { select: leaveTypeBrief } },
        })
    });

    if (created.status === RequestStatus.APPROVED) {
        await recomputeAttendance(employee.id, dateTimeUtils.fromDbDate(created.fromDate), dateTimeUtils.fromDbDate(created.toDate));
        return prisma.leaveApplication.findUniqueOrThrow({
            where: { id: created.id },
            include: { employee: { select: employeeBrief }, leaveType: { select: leaveTypeBrief } },
        });
    }
    return created;
}

const getMyLeaves = async (user: IRequestUser, query: IMyLeaveQuery) => {
    const employee = await employeeAccess.getEmployeeOfUser(user);
    const leaveYear = query.year ? await leaveCalendar.leaveYearByKey(employee.companyId, query.year) : null;

    return prisma.leaveApplication.findMany({
        where: {
            employeeId: employee.id,
            ...(query.status && { status: query.status }),
            ...(leaveYear && { fromDate: leaveYearRange(leaveYear) }),
        },
        include: { leaveType: { select: leaveTypeBrief } },
        orderBy: [{ fromDate: "desc" }, { createdAt: "desc" }],
    })
}

/** My balances for the running (or given) leave year: active types, plus inactive ones already used. */
const getMyBalances = async (user: IRequestUser, year?: number) => {
    const employee = await employeeAccess.getEmployeeOfUser(user);
    const leaveYear = await leaveCalendar.resolveLeaveYear(employee.companyId, year);
    const balances = await leaveCalendar.computeBalances(employee, leaveYear);

    return balances.filter((b) => b.leaveType.isActive || b.taken > 0 || b.pending > 0);
}

// requester may cancel while pending (same rule as reconciliation)
const cancelLeave = async (id: string, user: IRequestUser) => {
    const employee = await employeeAccess.getEmployeeOfUser(user);

    const { count } = await prisma.leaveApplication.updateMany({
        where: { id, employeeId: employee.id, status: RequestStatus.PENDING },
        data: { status: RequestStatus.CANCELLED, actionById: user.userId, actionAt: new Date() },
    })

    if (count === 0) {
        const exists = await prisma.leaveApplication.findFirst({ where: { id, employeeId: employee.id }, select: { status: true } });

        if (!exists) throw new AppError(status.NOT_FOUND, "Leave application not found");
        throw new AppError(status.BAD_REQUEST, `Only pending applications can be cancelled (this one is ${exists.status.toLowerCase()})`);
    }

    return prisma.leaveApplication.findUniqueOrThrow({ where: { id }, include: { leaveType: { select: leaveTypeBrief } } });
}

// ───────────── approvers (managers / direct supervisor) ─────────────

const getAllLeaves = async (user: IRequestUser, query: ILeaveQuery) => {
    const { page, limit, skip } = paginationUtils.calculatePagination({ page: query.page, limit: query.limit });

    const where: Prisma.LeaveApplicationWhereInput = {
        status: query.status ?? RequestStatus.PENDING,
        employee: { ...employeeAccess.employeeScope(user, query.companyId), isDeleted: false },
        ...(query.employeeId && { employeeId: query.employeeId }),
        ...(query.leaveTypeId && { leaveTypeId: query.leaveTypeId }),
        // overlap with [fromDate, toDate]
        ...(query.toDate && { fromDate: { lte: dateTimeUtils.toDbDate(query.toDate) } }),
        ...(query.fromDate && { toDate: { gte: dateTimeUtils.toDbDate(query.fromDate) } }),
    };

    const [data, total] = await Promise.all([
        prisma.leaveApplication.findMany({
            where,
            skip,
            take: limit,
            include: { employee: { select: employeeBrief }, leaveType: { select: leaveTypeBrief } },
            orderBy: query.orderBy === "fromDate"
                ? [{ fromDate: "asc" }, { id: "asc" }]
                : [{ createdAt: "desc" }, { id: "desc" }],
        }),
        prisma.leaveApplication.count({ where }),
    ]);

    return { meta: { page, limit, total, totalPages: Math.ceil(total / limit) }, data };
}

/** Visible to approvers in scope, and to the requester. */
const getLeaveById = async (id: string, user: IRequestUser) => {
    const me = await prisma.employee.findFirst({ where: { userId: user.userId }, select: { id: true } });

    const application = await prisma.leaveApplication.findFirst({
        where: {
            id,
            OR: [
                { employee: { ...employeeAccess.employeeScope(user), isDeleted: false } },
                ...(me ? [{ employeeId: me.id }] : []),
            ],
        },
        include: {
            employee: { select: { ...employeeBrief, userId: true, companyId: true, supervisorId: true } },
            leaveType: { select: leaveTypeBrief },
        },
    })

    if (!application) {
        throw new AppError(status.NOT_FOUND, "Leave application not found");
    }

    return application;
}

const recomputeAttendance = async (employeeId: string, fromDate: string, toDate: string) => {
    const employee = await attendanceEngine.loadEmployee(employeeId);
    if (!employee) return 0;
    const today = dateTimeUtils.todayIn(attendanceEngine.getTimeZone(employee));
    if (fromDate > today) return 0;
    const records = await attendanceEngine.computeRange(employee.id, fromDate, toDate < today ? toDate : today);
    return records.length;
}

const decideLeave = async (id: string, payload: IDecideLeavePayload, user: IRequestUser) => {
    const application = await getLeaveById(id, user);

    if (application.employee.userId === user.userId) {
        throw new AppError(status.FORBIDDEN, "You cannot approve or reject your own leave");
    }

    if (payload.expectedUpdatedAt && Date.parse(payload.expectedUpdatedAt) !== application.updatedAt.getTime()) {
        throw new AppError(status.CONFLICT, "The application changed. Review the latest version before deciding.");
    }

    if (application.status !== RequestStatus.PENDING) {
        throw new AppError(status.BAD_REQUEST, `Leave application is already ${application.status.toLowerCase()}`);
    }

    await employeeAccess.assertCanManageEmployee(user, application.employee);

    const fromDate = dateTimeUtils.fromDbDate(application.fromDate);
    const toDate = dateTimeUtils.fromDbDate(application.toDate);
    await leaveCalendar.withEmployeeLock(application.employeeId, async (tx) => {
        const latest = await tx.leaveApplication.findUnique({ where: { id }, select: { updatedAt: true, status: true } });
        if (!latest || latest.status !== RequestStatus.PENDING || latest.updatedAt.getTime() !== application.updatedAt.getTime()) {
            throw new AppError(status.CONFLICT, "This application changed. Refresh and review it again.");
        }

        let dayCount = application.dayCount;

        if (payload.status === RequestStatus.APPROVED) {
            const employee = await tx.employee.findUniqueOrThrow({ where: { id: application.employeeId } });

            // balance, overlap and holidays may have changed since the employee applied
            const plan = await planLeave(employee, {
                leaveTypeId: application.leaveTypeId,
                fromDate,
                toDate,
                dayType: application.dayType,
            }, { existing: { id } }, tx);

            dayCount = plan.dayCount;
        }

        // the status guard lets only one approver win
        const { count } = await tx.leaveApplication.updateMany({
            where: { id, status: RequestStatus.PENDING, updatedAt: application.updatedAt },
            data: {
                status: payload.status,
                dayCount,
                actionById: user.userId,
                actionAt: new Date(),
                actionRemarks: payload.remarks,
            },
        })

        if (count === 0) {
            throw new AppError(status.CONFLICT, "This application changed. Refresh and review it again.");
        }
    });

    // past / current days of the leave get L / LFH / LSH now
    const recomputedDays = payload.status === RequestStatus.APPROVED
        ? await recomputeAttendance(application.employeeId, fromDate, toDate)
        : 0;

    const leave = await prisma.leaveApplication.findUniqueOrThrow({
        where: { id },
        include: { employee: { select: employeeBrief }, leaveType: { select: leaveTypeBrief } },
    })

    return { leave, recomputedDays };
}

// ───────────── balances admin (managers) ─────────────

const findEmployeeInScope = async (user: IRequestUser, employeeId: string) => {
    const employee = await prisma.employee.findFirst({
        where: { id: employeeId, ...employeeAccess.employeeScope(user), isDeleted: false },
        select: { id: true, companyId: true, leaveGroupId: true },
    })

    if (!employee) {
        throw new AppError(status.NOT_FOUND, "Employee not found");
    }

    return employee;
}

const getEmployeeBalances = async (user: IRequestUser, query: IBalanceQuery) => {
    const employee = await findEmployeeInScope(user, query.employeeId);
    const leaveYear = await leaveCalendar.resolveLeaveYear(employee.companyId, query.year);

    return leaveCalendar.computeBalances(employee, leaveYear);
}

/** Set entitlement override, carry-forward and adjustment for one employee / type / year. */
const upsertLeaveBalance = async (user: IRequestUser, payload: IUpsertLeaveBalancePayload) => {
    const employee = await findEmployeeInScope(user, payload.employeeId);

    const leaveType = await prisma.leaveType.findFirst({
        where: { id: payload.leaveTypeId, companyId: employee.companyId, isDeleted: false },
        select: { id: true },
    })

    if (!leaveType) {
        throw new AppError(status.NOT_FOUND, "Leave type not found");
    }

    const data = {
        ...(payload.entitled !== undefined && { entitled: payload.entitled }),
        ...(payload.carried !== undefined && { carried: payload.carried }),
        ...(payload.adjusted !== undefined && { adjusted: payload.adjusted }),
        ...(payload.remarks !== undefined && { remarks: payload.remarks }),
    };

    return leaveCalendar.withEmployeeLock(employee.id, async (tx) => {
        const year = await leaveCalendar.leaveYearByKey(employee.companyId, payload.year, tx);
        leaveCalendar.assertLeaveYearOpen(year);

        await tx.leaveBalance.upsert({
            where: { employeeId_leaveTypeId_year: { employeeId: employee.id, leaveTypeId: leaveType.id, year: payload.year } },
            create: { companyId: employee.companyId, employeeId: employee.id, leaveTypeId: leaveType.id, year: payload.year, ...data },
            update: data,
        })

        const [balance] = await leaveCalendar.computeBalances(employee, year, [leaveType.id], tx);
        return balance;
    });
}

export const LeaveService = {
    computeBalances,
    planLeave,
    previewLeave,
    applyLeave,
    getMyLeaves,
    getMyBalances,
    cancelLeave,
    updateMyLeave,
    getAllLeaves,
    getLeaveById,
    decideLeave,
    getEmployeeBalances,
    upsertLeaveBalance,
}
