import { LeaveDayType, RequestStatus } from "../../../generated/prisma/enums";

export interface IApplyLeavePayload {
    leaveTypeId: string;
    fromDate: string; // "YYYY-MM-DD"
    toDate: string;   // "YYYY-MM-DD"
    dayType?: LeaveDayType; // FIRST_HALF / SECOND_HALF only for a single day
    reason: string;
    /** HR / admin applying on an employee's behalf; omitted = the logged-in user */
    employeeId?: string;
}

export type ILeavePreviewQuery = Omit<IApplyLeavePayload, "reason"> & {
    /** pending application being edited: excluded from the overlap check, its days given back */
    excludeId?: string;
};

export interface IDecideLeavePayload {
    expectedUpdatedAt?: string;
    status: "APPROVED" | "REJECTED";
    remarks?: string;
}

export interface IMyLeaveQuery {
    status?: RequestStatus;
    year?: number;
}

export interface ILeaveQuery {
    orderBy?: "fromDate";
    companyId?: string;
    status?: RequestStatus;
    employeeId?: string;
    leaveTypeId?: string;
    fromDate?: string;
    toDate?: string;
    page?: number;
    limit?: number;
}

export interface IBalanceQuery {
    employeeId: string;
    year?: number;
}

export interface IUpsertLeaveBalancePayload {
    employeeId: string;
    leaveTypeId: string;
    year: number;
    entitled?: number | null; // null = back to the leave type's yearlyDays
    carried?: number;
    adjusted?: number;
    remarks?: string;
}
