import z from "zod";

export const createEncashmentZodSchema = z.object({
    idempotencyKey: z.uuid().optional(),
    employeeId: z.uuid("Employee ID must be a valid UUID"),
    leaveTypeId: z.uuid("Leave type ID must be a valid UUID"),
    days: z.number("Days must be a number").positive("Days must be more than 0").max(366)
        .refine((d) => Number.isInteger(d * 2), "Days must be in half-day steps"),
    year: z.int().min(2000).max(2100).optional(), // leave-year key; default = running leave year
    salaryMonth: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, "Salary month must be YYYY-MM").optional(),
    remarks: z.string().trim().max(255).optional(),
})

export const encashmentQuerySchema = z.object({
    companyId: z.uuid().optional(),
    year: z.coerce.number().int().min(2000).max(2100).optional(),
    employeeId: z.uuid().optional(),
})

export const previewQuerySchema = z.object({
    employeeId: z.uuid(),
    year: z.coerce.number().int().min(2000).max(2100).optional(),
})

export type ICreateEncashmentPayload = z.infer<typeof createEncashmentZodSchema>;
export type IEncashmentQuery = z.infer<typeof encashmentQuerySchema>;
export type IEncashmentPreviewQuery = z.infer<typeof previewQuerySchema>;
