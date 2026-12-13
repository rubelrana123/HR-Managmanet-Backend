import { Router } from "express";
import { Role } from "../../../generated/prisma/enums";
import { checkAuth, checkPermission } from "../../middleware/checkAuth";
import { validateRequest } from "../../middleware/validateRequest";
import { LeaveYearController } from "./leaveYear.controller";
import { createLeaveYearZodSchema, updateLeaveYearZodSchema } from "./leaveYear.validation";

const router = Router();

const admins = [Role.SUPER_ADMIN, Role.ADMIN];

router.post("/", checkPermission("leave.settings.write"), validateRequest(createLeaveYearZodSchema), LeaveYearController.createLeaveYear);
router.get("/", checkPermission("leave.settings.read", [
    "leave.balances.read", "leave.encashment.read", "leave.adjustmentReport",
]), LeaveYearController.getLeaveYears);
router.patch("/:id", checkPermission("leave.settings.write"), validateRequest(updateLeaveYearZodSchema), LeaveYearController.updateLeaveYear);
router.delete("/:id", checkAuth(...admins), LeaveYearController.deleteLeaveYear);
// closing locks the year and carries balances forward: admins only
router.get("/:id/close-preview", checkAuth(...admins), LeaveYearController.getClosePreview);
router.post("/:id/close", checkAuth(...admins), LeaveYearController.closeLeaveYear);

export const LeaveYearRoutes = router;
