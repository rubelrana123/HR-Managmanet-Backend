/**
 * Shared leave rules (spec LV-4, LV-5, LV-6, 5.4): leave years, the company's process policy and
 * leave balances. Used by leave applications, visit applications, leave-year close, encashment and
 * the balance report, so the formula lives in one place.
 *
 * Leave year: the admin-defined LeaveYear row that contains a date. Balances are keyed by the year the
 * leave year ENDS in (LeaveBalance.year / LeaveEncashment.year): Jul 2026 – Jun 2027 is 2027. With no leave
 * years configured the key is simply the calendar year — the behaviour before leave years existed.
 * A date outside every configured year falls back to its calendar year (cut short where a configured
 * year begins) unless that key is already taken by a configured year; then the admin must add a year.
 * Keying by the end year means switching to e.g. a July–June year leaves Jan–Jun as its own "2026".
 *
 * remaining = (balance.entitled ?? leave-group days ?? leaveType.yearlyDays) + carried + adjusted
 *             − taken − pending − encashed            (null for unpaid types: no limit)
 */
import status from "http-status";
import { LeaveProcessPolicy, Prisma } from "../../../generated/prisma/client";
import { RequestStatus } from "../../../generated/prisma/enums";
import AppError from "../../errorHelpers/AppError";
import { prisma } from "../../lib/prisma";
import { dateTimeUtils, DEFAULT_TIME_ZONE } from "../../utils/dateTime";

export const ACTIVE_LEAVE_STATUSES = [RequestStatus.PENDING, RequestStatus.APPROVED];

// ───────────── leave years ─────────────

export interface ILeaveYear {
    /** balance key: the year the leave year ends in */
    key: number;
    name: string;
    from: string; // YYYY-MM-DD
    to: string;
    isClosed: boolean;
    /** null when no leave year is configured and the calendar year is used */
    id: string | null;
}

type LeaveYearRow = { id: string; name: string; startDate: Date; endDate: Date; isClosed: boolean };

/** Balance key of a configured leave year: the year it ends in. */
export const leaveYearKey = (endDate: Date | string) =>
    Number((typeof endDate === "string" ? endDate : dateTimeUtils.fromDbDate(endDate)).slice(0, 4));

const fromRow = (row: LeaveYearRow): ILeaveYear => ({
    key: leaveYearKey(row.endDate),
    name: row.name,
    from: dateTimeUtils.fromDbDate(row.startDate),
    to: dateTimeUtils.fromDbDate(row.endDate),
    isClosed: row.isClosed,
    id: row.id,
});

const yearBounds = (year: number) => ({
    gte: dateTimeUtils.toDbDate(`${year}-01-01`),
    lte: dateTimeUtils.toDbDate(`${year}-12-31`),
});

/**
 * Calendar-year fallback for `year`, cut short around configured leave years that overlap it
 * (`date`, when given, picks the uncovered stretch containing it).
 */
const calendarYear = async (companyId: string, year: number, date: string | undefined, db: Prisma.TransactionClient = prisma): Promise<ILeaveYear> => {
    const keyTaken = await db.leaveYear.findFirst({ where: { companyId, endDate: yearBounds(year) }, select: { name: true } });
    if (keyTaken) {
        throw new AppError(
            status.BAD_REQUEST,
            `No leave year covers ${date ?? year}. Add a leave year for it in Leave Year settings.`,
        );
    }

    let from = `${year}-01-01`;
    let to = `${year}-12-31`;
    const overlapping = await db.leaveYear.findMany({
        where: { companyId, startDate: { lte: dateTimeUtils.toDbDate(to) }, endDate: { gte: dateTimeUtils.toDbDate(from) } },
    });
    for (const row of overlapping) {
        const start = dateTimeUtils.fromDbDate(row.startDate);
        const end = dateTimeUtils.fromDbDate(row.endDate);
        // a configured year that starts inside this calendar year (after the date) ends the fallback early
        if (start > from && (!date || start > date)) to = to < start ? to : dateTimeUtils.addDays(start, -1);
        // one that ends inside it (before the date) starts the fallback late
        if (end < to && (!date || end < date)) from = from > end ? from : dateTimeUtils.addDays(end, 1);
    }

    return { key: year, name: String(year), from, to, isClosed: false, id: null };
}

/** The leave year containing `date` (calendar-year fallback if none is configured for it). */
const leaveYearForDate = async (companyId: string, date: string, db: Prisma.TransactionClient = prisma): Promise<ILeaveYear> => {
    const targetDate = dateTimeUtils.toDbDate(date);
    const row = await db.leaveYear.findFirst({ where: { companyId, startDate: { lte: targetDate }, endDate: { gte: targetDate } } });
    return row ? fromRow(row) : calendarYear(companyId, Number(date.slice(0, 4)), date, db);
}

/** The leave year with balance key `key` (the one ending in that year), else the calendar-year fallback. */
const leaveYearByKey = async (companyId: string, key: number, db: Prisma.TransactionClient = prisma): Promise<ILeaveYear> => {
    const row = await db.leaveYear.findFirst({ where: { companyId, endDate: yearBounds(key) }, orderBy: { endDate: "desc" } });
    return row ? fromRow(row) : calendarYear(companyId, key, undefined, db);
}

/** Today in the company's office time zone. */
const companyToday = async (companyId: string, db: Prisma.TransactionClient = prisma) => {
    const company = await db.company.findUnique({ where: { id: companyId }, select: { timeZone: true } });
    return dateTimeUtils.todayIn(company?.timeZone || DEFAULT_TIME_ZONE);
}

/** The running leave year (the one containing today). */
const currentLeaveYear = async (companyId: string, db: Prisma.TransactionClient = prisma) => leaveYearForDate(companyId, await companyToday(companyId, db), db);

/** `year` given → that leave year; otherwise the running one. */
const resolveLeaveYear = (companyId: string, key?: number, db: Prisma.TransactionClient = prisma) =>
    key ? leaveYearByKey(companyId, key, db) : currentLeaveYear(companyId, db);

const assertLeaveYearOpen = (leaveYear: ILeaveYear) => {
    if (leaveYear.isClosed) {
        throw new AppError(status.BAD_REQUEST, `Leave year ${leaveYear.name} is closed`);
    }
}

// ───────────── process policy ─────────────

export type IProcessPolicy = Omit<LeaveProcessPolicy, "id" | "createdAt" | "updatedAt" | "updatedById">;

/** Values used until the company saves its own policy: exactly the rules before policies existed. */
export const DEFAULT_PROCESS_POLICY: Omit<IProcessPolicy, "companyId"> = {
    allowHalfDay: true,
    allowMultipleApplications: false,
    allowNegativeBalance: false,
    maxDaysPerApplication: 90,
    maxBackdatedDays: null,
    minNoticeDays: 0,
    autoApproveAdminApplications: false,
    allowMultipleVisitsSameDate: false,
    maxVisitDays: 31,
};

const getProcessPolicy = async (companyId: string, db: Prisma.TransactionClient = prisma): Promise<IProcessPolicy> => {
    const row = await db.leaveProcessPolicy.findUnique({ where: { companyId } });
    if (!row) return { companyId, ...DEFAULT_PROCESS_POLICY };
    return {
        companyId,
        allowHalfDay: row.allowHalfDay,
        allowMultipleApplications: row.allowMultipleApplications,
        allowNegativeBalance: row.allowNegativeBalance,
        maxDaysPerApplication: row.maxDaysPerApplication,
        maxBackdatedDays: row.maxBackdatedDays,
        minNoticeDays: row.minNoticeDays,
        autoApproveAdminApplications: row.autoApproveAdminApplications,
        allowMultipleVisitsSameDate: row.allowMultipleVisitsSameDate,
        maxVisitDays: row.maxVisitDays,
    };
}

// ───────────── balances ─────────────

export interface IBalanceEmployee {
    id: string;
    leaveGroupId?: string | null;
}

export interface ILeaveBalance {
    leaveType: { id: string; name: string; code: string; isUnpaid: boolean; isActive: boolean; isHalfDayAllowed: boolean };
    year: number;
    entitled: number;
    carried: number;
    adjusted: number;
    total: number;
    taken: number;
    pending: number;
    encashed: number;
    remaining: number | null;
}

/**
 * Balances of many employees of ONE company for one leave year, in five queries.
 * Returns employeeId → one row per (non-deleted) leave type, ordered by name.
 */
const computeBalancesBulk = async (
    companyId: string,
    employees: IBalanceEmployee[],
    leaveYear: ILeaveYear,
    leaveTypeIds?: string[],
    db: Prisma.TransactionClient = prisma,
    excludeApplicationId?: string,
) => {
    const employeeIds = employees.map((e) => e.id);
    const groupIds = [...new Set(employees.map((e) => e.leaveGroupId).filter((g): g is string => !!g))];
    const typeFilter = leaveTypeIds ? { leaveTypeId: { in: leaveTypeIds } } : {};

    const [types, balances, sums, encashed, groupTypes, policy] = await Promise.all([
        db.leaveType.findMany({
            where: { companyId, isDeleted: false, ...(leaveTypeIds && { id: { in: leaveTypeIds } }) },
            orderBy: { name: "asc" },
        }),
        db.leaveBalance.findMany({ where: { employeeId: { in: employeeIds }, year: leaveYear.key, ...typeFilter } }),
        db.leaveApplication.groupBy({
            by: ["employeeId", "leaveTypeId", "status"],
            where: {
                employeeId: { in: employeeIds },
                status: { in: ACTIVE_LEAVE_STATUSES },
                ...(excludeApplicationId && { id: { not: excludeApplicationId } }),
                fromDate: { gte: dateTimeUtils.toDbDate(leaveYear.from), lte: dateTimeUtils.toDbDate(leaveYear.to) },
                ...typeFilter,
            },
            _sum: { dayCount: true },
        }),
        db.leaveEncashment.groupBy({
            by: ["employeeId", "leaveTypeId"],
            where: { employeeId: { in: employeeIds }, year: leaveYear.key, ...typeFilter },
            _sum: { days: true },
        }),
        groupIds.length
            ? db.leaveGroupType.findMany({ where: { leaveGroupId: { in: groupIds }, ...typeFilter } })
            : Promise.resolve([]),
        getProcessPolicy(companyId, db),
    ]);

    const key = (...parts: string[]) => parts.join("|");
    const balanceBy = new Map(balances.map((b) => [key(b.employeeId, b.leaveTypeId), b]));
    const sumBy = new Map(sums.map((s) => [key(s.employeeId, s.leaveTypeId, s.status), s._sum.dayCount ?? 0]));
    const encashedBy = new Map(encashed.map((e) => [key(e.employeeId, e.leaveTypeId), e._sum.days ?? 0]));
    const groupDaysBy = new Map(groupTypes.map((g) => [key(g.leaveGroupId, g.leaveTypeId), g.days]));

    const result = new Map<string, ILeaveBalance[]>();

    for (const employee of employees) {
        result.set(employee.id, types.map((type) => {
            const k = key(employee.id, type.id);
            const balance = balanceBy.get(k);
            const groupDays = employee.leaveGroupId ? groupDaysBy.get(key(employee.leaveGroupId, type.id)) : undefined;
            const entitled = balance?.entitled ?? groupDays ?? type.yearlyDays;
            const carried = balance?.carried ?? 0;
            const adjusted = balance?.adjusted ?? 0;
            const taken = sumBy.get(key(k, RequestStatus.APPROVED)) ?? 0;
            const pending = sumBy.get(key(k, RequestStatus.PENDING)) ?? 0;
            const enc = encashedBy.get(k) ?? 0;
            const total = entitled + carried + adjusted;

            return {
                leaveType: {
                    id: type.id,
                    name: type.name,
                    code: type.code,
                    isUnpaid: type.isUnpaid,
                    isActive: type.isActive,
                    // the company switch and the type flag must both allow it
                    isHalfDayAllowed: policy.allowHalfDay && type.isHalfDayAllowed,
                },
                year: leaveYear.key,
                entitled,
                carried,
                adjusted,
                total,
                taken,
                pending,
                encashed: enc,
                // unpaid leave is not limited by a balance
                remaining: type.isUnpaid ? null : total - taken - pending - enc,
            };
        }));
    }

    return result;
}

/** One employee's balances (every type, or the given ones). */
const computeBalances = async (
    employee: IBalanceEmployee & { companyId: string },
    leaveYear: ILeaveYear,
    leaveTypeIds?: string[],
    db: Prisma.TransactionClient = prisma,
    excludeApplicationId?: string,
) => (await computeBalancesBulk(employee.companyId, [employee], leaveYear, leaveTypeIds, db, excludeApplicationId)).get(employee.id) ?? [];

// All leave reservations and payouts for an employee must read balances after
// taking the same row lock, including when no LeaveBalance override exists.
const withEmployeeLock = <T>(employeeId: string, work: (tx: Prisma.TransactionClient) => Promise<T>) =>
    prisma.$transaction(async (tx) => {
        const rows = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM "employees" WHERE id = ${employeeId} FOR UPDATE`;
        if (!rows.length) throw new AppError(status.NOT_FOUND, "Employee not found");
        return work(tx);
    }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });

export const leaveCalendar = {
    withEmployeeLock,
    leaveYearForDate,
    leaveYearByKey,
    currentLeaveYear,
    resolveLeaveYear,
    assertLeaveYearOpen,
    companyToday,
    getProcessPolicy,
    computeBalances,
    computeBalancesBulk,
}
