import z from "zod";
import { LeaveDayType, RequestStatus } from "../../../generated/prisma/enums";
import { zDateString } from "../../shared/zodHelpers";

const leaveRange = {
    leaveTypeId: z.uuid("Leave type ID must be a valid UUID"),
    fromDate: zDateString("From date"),
    toDate: zDateString("To date"),
    dayType: z.enum(LeaveDayType, "Day type must be FULL, FIRST_HALF or SECOND_HALF").optional(),
};

type LeaveRange = { fromDate: string; toDate: string; dayType?: LeaveDayType };

const checkRange = (d: LeaveRange, ctx: z.RefinementCtx) => {
    if (d.toDate < d.fromDate) {
        ctx.addIssue({ code: "custom", message: "To date must be on or after from date", path: ["toDate"] });
    }
    if (d.dayType && d.dayType !== LeaveDayType.FULL && d.fromDate !== d.toDate) {
        ctx.addIssue({ code: "custom", message: "Half-day leave must start and end on the same day", path: ["dayType"] });
    }
}

const reason = z.string("Reason is required").trim().min(3, "Reason must be at least 3 characters").max(500);

// employeeId: HR / admin applying on an employee's behalf (omit to apply for yourself)
const onBehalfOf = { employeeId: z.uuid("Employee ID must be a valid UUID").optional() };

export const applyLeaveZodSchema = z.object({ ...leaveRange, ...onBehalfOf, reason }).superRefine(checkRange)

// excludeId: the pending application being edited (its own days are not a clash)
export const leavePreviewQuerySchema = z.object({ ...leaveRange, ...onBehalfOf, excludeId: z.uuid().optional() }).superRefine(checkRange)

// the requester edits their own pending application: same fields and rules as applying
export const updateMyLeaveZodSchema = z.object({ ...leaveRange, reason }).superRefine(checkRange)

export const decideLeaveZodSchema = z.object({
    expectedUpdatedAt: z.iso.datetime({ offset: true }).optional(),
    status: z.enum(["APPROVED", "REJECTED"], "Status must be APPROVED or REJECTED"),
    remarks: z.string().max(255).optional(),
})

const zYear = z.coerce.number().int().min(2000).max(2100);

export const myLeaveQuerySchema = z.object({
    status: z.enum(RequestStatus).optional(),
    year: zYear.optional(),
})

export const myBalanceQuerySchema = z.object({
    year: zYear.optional(),
})

export const leaveQuerySchema = z.object({
    orderBy: z.literal("fromDate").optional(),
    companyId: z.uuid().optional(),
    status: z.enum(RequestStatus).optional(),
    employeeId: z.uuid().optional(),
    leaveTypeId: z.uuid().optional(),
    fromDate: zDateString("From date").optional(),
    toDate: zDateString("To date").optional(),
    page: z.coerce.number().int().min(1).optional(),
    limit: z.coerce.number().int().min(1).max(100).optional(),
})

export const balanceQuerySchema = z.object({
    employeeId: z.uuid("Employee ID must be a valid UUID"),
    year: zYear.optional(),
})

export const upsertLeaveBalanceZodSchema = z.object({
    employeeId: z.uuid("Employee ID must be a valid UUID"),
    leaveTypeId: z.uuid("Leave type ID must be a valid UUID"),
    year: z.int("Year is required").min(2000).max(2100),
    entitled: z.number().min(0).max(365).nullable().optional(),
    carried: z.number().min(0).max(365).optional(),
    adjusted: z.number().min(-365).max(365).optional(),
    remarks: z.string().max(255).optional(),
})
