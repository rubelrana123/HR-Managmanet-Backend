/**
 * Company-wide leave settings (spec LV-6, LV-7): the leave process policy and the leave encashment
 * policy. One row each per company; before a company saves one, the defaults apply.
 */
import type { Prisma } from "../../../generated/prisma/client";
import status from "http-status";
import { EncashmentBasis } from "../../../generated/prisma/enums";
import AppError from "../../errorHelpers/AppError";
import { IRequestUser } from "../../interfaces/requestUser.interface";
import { prisma } from "../../lib/prisma";
import { tenantUtils } from "../../utils/tenant";
import { leaveCalendar } from "../leave/leave.calendar";
import { IEncashmentPolicyPayload, IProcessPolicyPayload } from "./leavePolicy.validation";

// ───────────── process policy ─────────────

const getProcessPolicy = async (user: IRequestUser, companyId?: string) => {
    const id = tenantUtils.resolveCompanyId(user, companyId);
    const stored = await prisma.leaveProcessPolicy.findUnique({ where: { companyId: id } });
    return { ...(await leaveCalendar.getProcessPolicy(id)), isDefault: !stored, updatedAt: stored?.updatedAt ?? null };
}

const saveProcessPolicy = async (payload: IProcessPolicyPayload, user: IRequestUser) => {
    const { companyId: requested, ...data } = payload;
    const companyId = tenantUtils.resolveCompanyId(user, requested);

    await prisma.leaveProcessPolicy.upsert({
        where: { companyId },
        create: { companyId, ...data, updatedById: user.userId },
        update: { ...data, updatedById: user.userId },
    })
    return getProcessPolicy(user, companyId);
}

// ───────────── encashment policy ─────────────

export const DEFAULT_ENCASHMENT_POLICY = {
    isEnabled: false,
    leaveTypeIds: [] as string[],
    basis: EncashmentBasis.FIXED as EncashmentBasis,
    fixedAmountPerDay: null as number | null,
    perDayDivisor: 30,
    maxDaysPerYear: null as number | null,
    minBalanceToKeep: 0,
};

/** Stored policy (Decimal → number) or the defaults. */
const readEncashmentPolicy = async (companyId: string, db: Prisma.TransactionClient = prisma) => {
    const row = await db.leaveEncashmentPolicy.findUnique({ where: { companyId } });
    if (!row) return { companyId, ...DEFAULT_ENCASHMENT_POLICY, isDefault: true, updatedAt: null as Date | null };
    return {
        companyId,
        isEnabled: row.isEnabled,
        leaveTypeIds: row.leaveTypeIds,
        basis: row.basis,
        fixedAmountPerDay: row.fixedAmountPerDay === null ? null : Number(row.fixedAmountPerDay),
        perDayDivisor: row.perDayDivisor,
        maxDaysPerYear: row.maxDaysPerYear,
        minBalanceToKeep: row.minBalanceToKeep,
        isDefault: false,
        updatedAt: row.updatedAt as Date | null,
    };
}

const getEncashmentPolicy = async (user: IRequestUser, companyId?: string) =>
    readEncashmentPolicy(tenantUtils.resolveCompanyId(user, companyId));

const saveEncashmentPolicy = async (payload: IEncashmentPolicyPayload, user: IRequestUser) => {
    const { companyId: requested, ...data } = payload;
    const companyId = tenantUtils.resolveCompanyId(user, requested);

    // eligible types must be the company's paid leave types (unpaid ones have no balance to encash)
    if (data.leaveTypeIds.length) {
        const types = await prisma.leaveType.findMany({
            where: { companyId, isDeleted: false, id: { in: data.leaveTypeIds } },
            select: { id: true, name: true, isUnpaid: true },
        })
        if (types.length !== new Set(data.leaveTypeIds).size) {
            throw new AppError(status.BAD_REQUEST, "One or more leave types were not found");
        }
        const unpaid = types.find((t) => t.isUnpaid);
        if (unpaid) throw new AppError(status.BAD_REQUEST, `${unpaid.name} is unpaid and can't be encashed`);
    }

    const values = { ...data, leaveTypeIds: [...new Set(data.leaveTypeIds)], updatedById: user.userId };
    await prisma.leaveEncashmentPolicy.upsert({
        where: { companyId },
        create: { companyId, ...values },
        update: values,
    })
    return readEncashmentPolicy(companyId);
}

export const LeavePolicyService = {
    getProcessPolicy,
    saveProcessPolicy,
    readEncashmentPolicy,
    getEncashmentPolicy,
    saveEncashmentPolicy,
}
