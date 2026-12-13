/**
 * Attendance engine: turns APPROVED punches into one DailyAttendance row per employee-day.
 *
 * Flag rules (spec 5.1), first match wins:
 *   1. holiday for the employee's branch / department      -> H
 *   2. policy day is a weekend                             -> W
 *   3. approved leave: full day -> L, 1st half -> LFH, 2nd half -> LSH   (TODO: HL hourly, V visit)
 *   4. no in-punch                                         -> A
 *   5. in <= policy in + delay buffer                      -> P
 *      in <= policy in + extreme delay buffer              -> D
 *      later                                              -> E
 *   6. out before early-out time -> isEarlyOut; no out on a past day -> isMissedOut
 *
 * Policy = mapping with the latest effectiveDate <= date; employee mapping beats
 * department, department beats branch, branch beats company-wide.
 */
import { AttendancePolicyDay, AttendancePunch, Prisma } from "../../../generated/prisma/client";
import { AttendanceApprovalStatus, AttendanceFlag, DayType, JobStatus, LeaveDayType, PunchSource, PunchType, RequestStatus } from "../../../generated/prisma/enums";
import { prisma } from "../../lib/prisma";
import { dateTimeUtils } from "../../utils/dateTime";

// employees who are expected to attend
export const IN_SERVICE_STATUSES: JobStatus[] = [JobStatus.ACTIVE, JobStatus.CONFIRMED, JobStatus.NON_CONFIRM];

const employeeSelect = {
    id: true,
    userId: true,
    companyId: true,
    branchId: true,
    departmentId: true,
    supervisorId: true,
    joinDate: true,
    separationDate: true,
    isDeleted: true,
    branch: { select: { timeZone: true } },
    company: { select: { timeZone: true } },
} satisfies Prisma.EmployeeSelect;

export type AttendanceEmployee = Prisma.EmployeeGetPayload<{ select: typeof employeeSelect }>;

type ScopedEmployee = Pick<AttendanceEmployee, "id" | "branchId" | "departmentId">;

const loadEmployee = (employeeId: string) =>
    prisma.employee.findUnique({ where: { id: employeeId }, select: employeeSelect });

/** Office time zone of an employee: their branch's, else the company's (see dateTimeUtils.timeZoneOf). */
const getTimeZone = (employee: { branch?: { timeZone: string | null } | null; company?: { timeZone: string } | null }) =>
    dateTimeUtils.timeZoneOf(employee);

// ───────────── company calendar (policies + holidays), loaded once per range ─────────────

const policyInclude = { policy: { include: { days: true } } } satisfies Prisma.AttendancePolicyMappingInclude;

type PolicyMapping = Prisma.AttendancePolicyMappingGetPayload<{ include: typeof policyInclude }>;
type HolidayWithScopes = Prisma.HolidayGetPayload<{ include: { scopes: true } }>;

const leaveSelect = {
    id: true,
    employeeId: true,
    fromDate: true,
    toDate: true,
    dayType: true,
} satisfies Prisma.LeaveApplicationSelect;

export type CalendarLeave = Prisma.LeaveApplicationGetPayload<{ select: typeof leaveSelect }>;

const visitSelect = {
    id: true,
    employeeId: true,
    fromDate: true,
    toDate: true,
} satisfies Prisma.VisitApplicationSelect;

export type CalendarVisit = Prisma.VisitApplicationGetPayload<{ select: typeof visitSelect }>;

export interface ICompanyCalendar {
    mappings: PolicyMapping[];
    holidays: HolidayWithScopes[];
    leaves: CalendarLeave[]; // APPROVED leave applications of the company overlapping the range
    visits: CalendarVisit[]; // APPROVED visit applications of the company overlapping the range
}

/** Every policy mapping, holiday and approved leave of a company that can affect dates in [fromDate, toDate]. */
const loadCompanyCalendar = async (companyId: string, fromDate: string, toDate: string, db: Prisma.TransactionClient = prisma): Promise<ICompanyCalendar> => {
    const from = dateTimeUtils.toDbDate(fromDate);
    const to = dateTimeUtils.toDbDate(toDate);

    const [mappings, holidays, leaves, visits] = await Promise.all([
        db.attendancePolicyMapping.findMany({
            where: {
                companyId,
                effectiveDate: { lte: to },
                policy: { isDeleted: false, isActive: true, effectiveFrom: { lte: to } },
            },
            include: policyInclude,
        }),
        db.holiday.findMany({
            where: { companyId, isDeleted: false, fromDate: { lte: to }, toDate: { gte: from } },
            include: { scopes: true },
        }),
        db.leaveApplication.findMany({
            where: { companyId, status: RequestStatus.APPROVED, fromDate: { lte: to }, toDate: { gte: from } },
            select: leaveSelect,
        }),
        db.visitApplication.findMany({
            where: { companyId, status: RequestStatus.APPROVED, fromDate: { lte: to }, toDate: { gte: from } },
            select: visitSelect,
        }),
    ]);

    return { mappings, holidays, leaves, visits };
}

// a null scope column means "everyone"
const scopeMatches = (scopeValue: string | null, employeeValue: string | null) =>
    scopeValue === null || scopeValue === employeeValue;

/** Policy that applies to an employee on a date (most specific mapping, then latest effective date). */
const pickPolicy = (mappings: PolicyMapping[], employee: ScopedEmployee, dateStr: string) => {
    const date = dateTimeUtils.toDbDate(dateStr).getTime();

    const specificity = (m: PolicyMapping) =>
        (m.employeeId ? 4 : 0) + (m.departmentId ? 2 : 0) + (m.branchId ? 1 : 0);

    const candidates = mappings.filter((m) =>
        m.effectiveDate.getTime() <= date &&
        m.policy.effectiveFrom.getTime() <= date &&
        scopeMatches(m.employeeId, employee.id) &&
        scopeMatches(m.departmentId, employee.departmentId) &&
        scopeMatches(m.branchId, employee.branchId));

    candidates.sort((a, b) =>
        specificity(b) - specificity(a) || b.effectiveDate.getTime() - a.effectiveDate.getTime());

    return candidates[0]?.policy ?? null;
}

/** Holiday for an employee on a date: no scopes = everyone, else any matching branch / department scope. */
const pickHoliday = (holidays: HolidayWithScopes[], employee: ScopedEmployee, dateStr: string) => {
    const date = dateTimeUtils.toDbDate(dateStr).getTime();

    return holidays.find((h) =>
        h.fromDate.getTime() <= date &&
        h.toDate.getTime() >= date &&
        (h.scopes.length === 0 || h.scopes.some((s) =>
            scopeMatches(s.branchId, employee.branchId) && scopeMatches(s.departmentId, employee.departmentId)))) ?? null;
}

/** Approved leave of an employee covering a date, if any. */
const pickLeave = (leaves: CalendarLeave[], employeeId: string, dateStr: string) => {
    const date = dateTimeUtils.toDbDate(dateStr).getTime();

    return leaves.find((l) =>
        l.employeeId === employeeId &&
        l.fromDate.getTime() <= date &&
        l.toDate.getTime() >= date) ?? null;
}

/** Approved visit application of an employee covering a date, if any. */
const pickVisit = (visits: CalendarVisit[], employeeId: string, dateStr: string) => {
    const date = dateTimeUtils.toDbDate(dateStr).getTime();

    return visits.find((v) =>
        v.employeeId === employeeId &&
        v.fromDate.getTime() <= date &&
        v.toDate.getTime() >= date) ?? null;
}

const LEAVE_FLAGS: Record<LeaveDayType, AttendanceFlag> = {
    [LeaveDayType.FULL]: AttendanceFlag.L,
    [LeaveDayType.FIRST_HALF]: AttendanceFlag.LFH,
    [LeaveDayType.SECOND_HALF]: AttendanceFlag.LSH,
};

const resolvePolicy = async (employee: AttendanceEmployee, dateStr: string) => {
    const { mappings } = await loadCompanyCalendar(employee.companyId, dateStr, dateStr);
    return pickPolicy(mappings, employee, dateStr);
}

const findHoliday = async (employee: AttendanceEmployee, dateStr: string) => {
    const { holidays } = await loadCompanyCalendar(employee.companyId, dateStr, dateStr);
    return pickHoliday(holidays, employee, dateStr);
}

// ───────────── pure evaluation ─────────────

type PolicyDayInput = Pick<AttendancePolicyDay, "dayType" | "inTime" | "workingHours" | "delayBufferMinutes" | "extremeDelayBufferMinutes" | "earlyOutTime">;
type PunchInput = Pick<AttendancePunch, "punchType" | "punchTime" | "address">;

interface IEvaluateDayInput {
    dateStr: string;
    today: string;
    timeZone: string;
    day: PolicyDayInput | null;   // policy row for this weekday (null = no policy mapped)
    isHoliday: boolean;
    leaveDayType?: LeaveDayType | null; // approved leave covering this date
    isOnVisit?: boolean;          // approved visit application covering this date
    punches: PunchInput[];        // APPROVED punches, any order
}

/** Pure flag / timing calculation for one employee-day (no database access). */
const evaluateDay = ({ dateStr, today, timeZone, day, isHoliday, leaveDayType, isOnVisit, punches }: IEvaluateDayInput) => {
    const sorted = [...punches].sort((a, b) => a.punchTime.getTime() - b.punchTime.getTime());

    // first IN of the day, last OUT after it
    const inPunch = sorted.find((p) => p.punchType === PunchType.IN) ?? null;
    const outPunch = [...sorted].reverse().find((p) =>
        p.punchType === PunchType.OUT && (!inPunch || p.punchTime > inPunch.punchTime)) ?? null;

    // minutes since local midnight of the work date (> 1440 when out is after midnight)
    const dayStart = dateTimeUtils.zonedTimeToUtc(dateStr, "00:00", timeZone).getTime();
    const minutesOfWorkDay = (instant: Date) => Math.round((instant.getTime() - dayStart) / 60_000);

    const inMinutes = inPunch ? minutesOfWorkDay(inPunch.punchTime) : null;
    const outMinutes = outPunch ? minutesOfWorkDay(outPunch.punchTime) : null;

    const policyInMinutes = day ? dateTimeUtils.timeToMinutes(day.inTime) : null;
    let policyOutMinutes: number | null = null;

    if (day && policyInMinutes !== null) {
        policyOutMinutes = day.earlyOutTime
            ? dateTimeUtils.timeToMinutes(day.earlyOutTime)
            : policyInMinutes + Math.round(day.workingHours * 60);

        // night shift (e.g. 22:00 → 06:00): out time is on the next calendar day
        if (policyOutMinutes <= policyInMinutes) policyOutMinutes += 1440;
    }

    let flag: AttendanceFlag;
    let lateMinutes = 0;

    if (isHoliday) {
        flag = AttendanceFlag.H;
    } else if (day?.dayType === DayType.WEEKEND) {
        flag = AttendanceFlag.W;
    } else if (leaveDayType) {
        // half-day leave still records the punches of the worked half, but lateness is not judged
        flag = LEAVE_FLAGS[leaveDayType];
    } else if (isOnVisit) {
        // spec 5.1 rule 3: an approved visit day counts as V (punches, if any, are still recorded)
        flag = AttendanceFlag.V;
    } else if (inMinutes === null) {
        // TODO: hourly leave → HL
        flag = AttendanceFlag.A;
    } else if (!day || policyInMinutes === null) {
        flag = AttendanceFlag.P; // no policy mapped: present, lateness not judged
    } else {
        lateMinutes = Math.max(0, inMinutes - policyInMinutes);

        if (lateMinutes <= day.delayBufferMinutes) flag = AttendanceFlag.P;
        else if (lateMinutes <= day.extremeDelayBufferMinutes) flag = AttendanceFlag.D;
        else flag = AttendanceFlag.E;
    }

    const isWorkingDay = flag === AttendanceFlag.P || flag === AttendanceFlag.D || flag === AttendanceFlag.E;
    const earlyOutMinutes = isWorkingDay && outMinutes !== null && policyOutMinutes !== null
        ? Math.max(0, policyOutMinutes - outMinutes)
        : 0;

    return {
        inTime: inPunch?.punchTime ?? null,
        outTime: outPunch?.punchTime ?? null,
        inAddress: inPunch?.address ?? null,
        outAddress: outPunch?.address ?? null,
        workingMinutes: inMinutes !== null && outMinutes !== null ? Math.max(0, outMinutes - inMinutes) : 0,
        policyInTime: day?.inTime ?? null,
        policyOutTime: policyOutMinutes !== null ? dateTimeUtils.minutesToTime(policyOutMinutes) : null,
        flag,
        lateMinutes: isWorkingDay ? lateMinutes : 0,
        earlyOutMinutes,
        isEarlyOut: earlyOutMinutes > 0,
        isMissedOut: inPunch !== null && outPunch === null && dateStr < today,
    };
}

/** Flag of a day with no punches yet (W / H / L / A) — used by the today dashboard. */
const previewFlag = (calendar: ICompanyCalendar, employee: ScopedEmployee, dateStr: string, timeZone: string) => {
    const policy = pickPolicy(calendar.mappings, employee, dateStr);
    const day = policy?.days.find((d) => d.weekday === dateTimeUtils.weekdayOf(dateStr)) ?? null;
    const isHoliday = Boolean(pickHoliday(calendar.holidays, employee, dateStr));
    const leaveDayType = pickLeave(calendar.leaves, employee.id, dateStr)?.dayType ?? null;
    const isOnVisit = Boolean(pickVisit(calendar.visits, employee.id, dateStr));

    return evaluateDay({ dateStr, today: dateStr, timeZone, day, isHoliday, leaveDayType, isOnVisit, punches: [] }).flag;
}

// ───────────── persistence ─────────────

interface IComputeOptions {
    isManuallyEdited?: boolean;
    remarks?: string;
}

const isUniqueViolation = (error: unknown) =>
    error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002";

/**
 * Recompute (upsert) the daily records of one employee for every date in [fromDate, toDate].
 * Loads policies, holidays, punches and existing rows once for the whole range.
 * Dates outside employment or in the future get no record (an existing one is removed).
 */
const computeRange = async (
    employeeId: string,
    fromDate: string,
    toDate: string,
    options: IComputeOptions = {},
    calendar?: ICompanyCalendar,
) => {
    const employee = await loadEmployee(employeeId);

    if (!employee || employee.isDeleted) return [];

    const timeZone = getTimeZone(employee);
    const today = dateTimeUtils.todayIn(timeZone);
    const joined = dateTimeUtils.fromDbDate(employee.joinDate);
    const separated = employee.separationDate ? dateTimeUtils.fromDbDate(employee.separationDate) : null;

    const dates = dateTimeUtils.eachDate(fromDate, toDate);
    const isValid = (d: string) => d >= joined && (!separated || d <= separated) && d <= today;
    const validDates = dates.filter(isValid);
    const invalidDates = dates.filter((d) => !isValid(d));

    if (invalidDates.length > 0) {
        await prisma.dailyAttendance.deleteMany({
            where: { employeeId, attendanceDate: { in: invalidDates.map(dateTimeUtils.toDbDate) } },
        });
    }

    if (validDates.length === 0) return [];

    const rangeFrom = dateTimeUtils.toDbDate(validDates[0]);
    const rangeTo = dateTimeUtils.toDbDate(validDates[validDates.length - 1]);

    const [cal, punches, existingRows] = await Promise.all([
        calendar ?? loadCompanyCalendar(employee.companyId, validDates[0], validDates[validDates.length - 1]),
        prisma.attendancePunch.findMany({
            where: {
                employeeId,
                attendanceDate: { gte: rangeFrom, lte: rangeTo },
                status: AttendanceApprovalStatus.APPROVED,
            },
            orderBy: { punchTime: "asc" },
        }),
        prisma.dailyAttendance.findMany({
            where: { employeeId, attendanceDate: { gte: rangeFrom, lte: rangeTo } },
        }),
    ]);

    const punchesByDate = new Map<string, typeof punches>();
    for (const p of punches) {
        const key = dateTimeUtils.fromDbDate(p.attendanceDate);
        punchesByDate.set(key, [...(punchesByDate.get(key) ?? []), p]);
    }

    const existingByDate = new Map(existingRows.map((r) => [dateTimeUtils.fromDbDate(r.attendanceDate), r]));

    const writes = validDates.map((dateStr) => {
        const date = dateTimeUtils.toDbDate(dateStr);
        const policy = pickPolicy(cal.mappings, employee, dateStr);
        const holiday = pickHoliday(cal.holidays, employee, dateStr);
        const day = policy?.days.find((d) => d.weekday === dateTimeUtils.weekdayOf(dateStr)) ?? null;
        const leave = pickLeave(cal.leaves, employee.id, dateStr);
        const existing = existingByDate.get(dateStr);

        const evaluated = evaluateDay({
            dateStr,
            today,
            timeZone,
            day,
            isHoliday: Boolean(holiday),
            leaveDayType: leave?.dayType ?? null,
            isOnVisit: Boolean(pickVisit(cal.visits, employee.id, dateStr)),
            punches: punchesByDate.get(dateStr) ?? [],
        });

        const data = {
            companyId: employee.companyId,
            ...evaluated,
            isManuallyEdited: Boolean(existing?.isManuallyEdited || options.isManuallyEdited),
            remarks: options.remarks ?? existing?.remarks ?? (holiday ? holiday.description : null),
            attendancePolicyId: policy?.id ?? null,
        };

        return () => prisma.dailyAttendance.upsert({
            where: { employeeId_attendanceDate: { employeeId, attendanceDate: date } },
            create: { ...data, employeeId, attendanceDate: date },
            update: data,
        });
    });

    try {
        return await prisma.$transaction(writes.map((w) => w()));
    } catch (error) {
        // two concurrent recomputes both tried to create the same row: retry once (now it's an update)
        if (!isUniqueViolation(error)) throw error;
        return prisma.$transaction(writes.map((w) => w()));
    }
}

/** Recompute (upsert) the daily record of one employee for one local date. */
const computeDailyAttendance = async (employeeId: string, dateStr: string, options: IComputeOptions = {}) => {
    const [record] = await computeRange(employeeId, dateStr, dateStr, options);
    return record ?? null;
}

interface IManualPunches {
    employee: AttendanceEmployee;
    dateStr: string;
    inTime?: string;  // local "HH:mm"
    outTime?: string; // local "HH:mm"; earlier than (or equal to) in-time means next day
    actorUserId: string;
    remarks?: string;
}

/**
 * Inside a transaction: discard the day's punches of the replaced type(s)
 * and add MANUAL approved punches. Call computeDailyAttendance after commit.
 */
const writeManualPunches = async (tx: Prisma.TransactionClient, { employee, dateStr, inTime, outTime, actorUserId, remarks }: IManualPunches) => {
    const timeZone = getTimeZone(employee);
    const date = dateTimeUtils.toDbDate(dateStr);
    const now = new Date();

    const discard = (punchType: PunchType) => tx.attendancePunch.updateMany({
        where: {
            employeeId: employee.id,
            attendanceDate: date,
            punchType,
            status: { in: [AttendanceApprovalStatus.APPROVED, AttendanceApprovalStatus.PENDING] },
        },
        data: {
            status: AttendanceApprovalStatus.DISCARDED,
            actionById: actorUserId,
            actionAt: now,
            actionRemarks: "Replaced by manual correction",
        },
    });

    const manualPunch = (punchType: PunchType, punchTime: Date) => tx.attendancePunch.create({
        data: {
            companyId: employee.companyId,
            employeeId: employee.id,
            attendanceDate: date,
            punchType,
            punchTime,
            source: PunchSource.MANUAL,
            status: AttendanceApprovalStatus.APPROVED,
            remarks,
            actionById: actorUserId,
            actionAt: now,
        },
    });

    let referenceInMinutes: number | null = inTime ? dateTimeUtils.timeToMinutes(inTime) : null;

    if (inTime) {
        await discard(PunchType.IN);
        await manualPunch(PunchType.IN, dateTimeUtils.zonedTimeToUtc(dateStr, inTime, timeZone));
    } else {
        const currentIn = await tx.attendancePunch.findFirst({
            where: { employeeId: employee.id, attendanceDate: date, punchType: PunchType.IN, status: AttendanceApprovalStatus.APPROVED },
            orderBy: { punchTime: "asc" },
        });
        referenceInMinutes = currentIn ? dateTimeUtils.getZonedParts(currentIn.punchTime, timeZone).minutes : null;
    }

    if (outTime) {
        const crossesMidnight = referenceInMinutes !== null && dateTimeUtils.timeToMinutes(outTime) <= referenceInMinutes;
        const outDate = crossesMidnight ? dateTimeUtils.addDays(dateStr, 1) : dateStr;

        await discard(PunchType.OUT);
        await manualPunch(PunchType.OUT, dateTimeUtils.zonedTimeToUtc(outDate, outTime, timeZone));
    }
}

/** Manual correction (daily edit / manual entry): replace punches, then recompute the day. */
const replaceDayPunches = async (input: IManualPunches) => {
    await prisma.$transaction((tx) => writeManualPunches(tx, input));

    return computeDailyAttendance(input.employee.id, input.dateStr, { isManuallyEdited: true, remarks: input.remarks });
}

export const attendanceEngine = {
    loadEmployee,
    getTimeZone,
    loadCompanyCalendar,
    pickPolicy,
    pickHoliday,
    pickLeave,
    pickVisit,
    resolvePolicy,
    findHoliday,
    evaluateDay,
    previewFlag,
    computeRange,
    computeDailyAttendance,
    writeManualPunches,
    replaceDayPunches,
}
