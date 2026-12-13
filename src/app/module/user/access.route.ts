import { Router, type Request } from "express";
import z from "zod";
import type { Prisma } from "../../../generated/prisma/client";
import AppError from "../../errorHelpers/AppError";
import { prisma } from "../../lib/prisma";
import { checkAuth } from "../../middleware/checkAuth";
import { catchAsync } from "../../shared/catchAsync";
import { grantSchema, permissionCatalog, readGrants } from "../../utils/permissions";
import { tenantUtils } from "../../utils/tenant";

const router = Router();
const account = {
    id: true, name: true, email: true, role: true, status: true, companyId: true, employee: { select: {
        id: true, employeeCode: true, supervisorId: true,
    } }, admin: { select: { id: true } }, permissionGrants: true, accessVersion: true,
} as const;

const allowed = (req: Request): Prisma.UserWhereInput => ({
    ...tenantUtils.companyScope(req.user),
    isDeleted: false,
    role: { in: req.user.role === "SUPER_ADMIN" ? ["ADMIN", "EMPLOYEE"] : ["EMPLOYEE"] },
});
const version = z.number().int().nonnegative();
const grantsInput = z.object({
    version, grants: z.array(grantSchema).max(permissionCatalog.length)
        .refine(grants => new Set(grants.map(grant => grant.permission)).size === grants.length, "Duplicate permission")
        .refine(grants => {
            const permissions = new Set(grants.map(grant => grant.permission));
            return !permissions.has("leave.balances.write") || permissions.has("leave.balances.read");
        }, "Grant leave balance read access before allowing adjustments."),
});
const statusInput = z.object({ version, status: z.enum(["ACTIVE", "BLOCKED"]) });
const accessInput = grantsInput.partial({ grants: true }).extend({ status: statusInput.shape.status.optional() })
    .refine(input => input.grants !== undefined || input.status !== undefined, "Choose an access change");

router.use(checkAuth("SUPER_ADMIN", "ADMIN"));
router.get("/catalog", (_req, res) => { res.json({ success: true, data: permissionCatalog }); });
router.get("/", catchAsync(async (req, res) => {
    const companyId = tenantUtils.resolveCompanyId(req.user, z.uuid().optional().parse(req.query.companyId));
    const search = z.string().trim().max(120).optional().parse(req.query.search);
    const page = z.coerce.number().int().min(1).max(100000).default(1).parse(req.query.page);
    const where = { ...allowed(req), companyId, ...(search && { OR: [
        { name: { contains: search, mode: "insensitive" as const } },
        { email: { contains: search, mode: "insensitive" as const } },
        { employee: { employeeCode: { contains: search, mode: "insensitive" as const } } },
    ] }) };
    const [data, total] = await Promise.all([
        prisma.user.findMany({ where, select: account, orderBy: [{ name: "asc" }, { id: "asc" }], skip: (page - 1) * 25, take: 25 }),
        prisma.user.count({ where }),
    ]);
    res.json({ success: true, data, meta: { total, page, limit: 25, totalPages: Math.ceil(total / 25) } });
}));
router.get("/:id", catchAsync(async (req, res) => {
    const data = await prisma.user.findFirstOrThrow({ where: { id: String(req.params.id), ...allowed(req) }, select: account });
    res.json({ success: true, data });
}));

async function changeAccess(req: Request, input: z.infer<typeof accessInput>) {
    const where = { id: String(req.params.id), AND: [allowed(req), ...(input.grants !== undefined ? [{ role: "EMPLOYEE" as const }] : [])] };
    return prisma.$transaction(async tx => {
        const before = await tx.user.findFirstOrThrow({ where, select: account });
        const changes = { permissionGrants: input.grants, status: input.status };
        const updated = await tx.user.updateMany({
            where: { ...where, accessVersion: input.version },
            data: { ...changes, accessVersion: { increment: 1 } },
        });
        if (updated.count !== 1) throw new AppError(409, "Access changed. Reload the user and try again.");
        if (input.status === "BLOCKED") await tx.session.deleteMany({ where: { userId: before.id } });
        const after = await tx.user.findUniqueOrThrow({ where: { id: before.id }, select: account });
        await tx.userAccessAudit.create({ data: {
            targetUserId: before.id, actorUserId: req.user.userId,
            previous: { status: before.status, grants: readGrants(before.permissionGrants) },
            current: { status: after.status, grants: readGrants(after.permissionGrants) },
        } });
        return after;
    });
}
router.put("/:id/grants", catchAsync(async (req, res) => {
    res.json({ success: true, data: await changeAccess(req, grantsInput.parse(req.body)) });
}));
router.patch("/:id/status", catchAsync(async (req, res) => {
    res.json({ success: true, data: await changeAccess(req, statusInput.parse(req.body)) });
}));
router.patch("/:id", catchAsync(async (req, res) => {
    res.json({ success: true, data: await changeAccess(req, accessInput.parse(req.body)) });
}));
export const AccessRoutes = router;
