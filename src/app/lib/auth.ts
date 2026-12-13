import { betterAuth } from "better-auth";
import { prismaAdapter } from "better-auth/adapters/prisma";
import { APIError, createAuthMiddleware } from "better-auth/api";
import { bearer } from "better-auth/plugins";
import { Role, UserStatus } from "../../generated/prisma/enums";
import { envVars } from "../config/env";
import { PASSWORD_MAX_LENGTH, PASSWORD_MIN_LENGTH } from "../shared/zodHelpers";
import { prisma } from "./prisma";

const PUBLIC_AUTH_PATHS = ["/get-session", "/sign-out"];

export const auth = betterAuth({
    baseURL: envVars.BETTER_AUTH_URL,
    secret: envVars.BETTER_AUTH_SECRET,
    database: prismaAdapter(prisma, {
        provider: "postgresql",
    }),

    emailAndPassword: {
        enabled: true,
        // no email service — accounts are created (and trusted) by Admin / HR
        requireEmailVerification: false,
        // keep in sync with zPassword (shared/zodHelpers.ts)
        minPasswordLength: PASSWORD_MIN_LENGTH,
        maxPasswordLength: PASSWORD_MAX_LENGTH,
    },

    user: {
        // `input: false` → these can never be set through the public
        // /api/auth/* endpoints (sign-up, update-user). The user service
        // sets them with Prisma right after the account is created.
        additionalFields: {
            role: {
                type: "string",
                required: true,
                defaultValue: Role.EMPLOYEE,
                input: false,
            },

            status: {
                type: "string",
                required: true,
                defaultValue: UserStatus.ACTIVE,
                input: false,
            },

            companyId: {
                type: "string",
                required: false,
                defaultValue: null,
                input: false,
            },

            needPasswordChange: {
                type: "boolean",
                required: true,
                defaultValue: false,
                input: false,
            },

            isDeleted: {
                type: "boolean",
                required: true,
                defaultValue: false,
                input: false,
            },

            deletedAt: {
                type: "date",
                required: false,
                defaultValue: null,
                input: false,
            },
        }
    },

    hooks: {
        // All auth flows go through /api/v1/auth (which calls auth.api.* server-side,
        // with no request attached). Over HTTP, /api/auth only exposes session read / sign out;
        // sign-up, sign-in (bypasses our status checks), update-user etc. are blocked.
        before: createAuthMiddleware(async (ctx) => {
            if (ctx.request && !PUBLIC_AUTH_PATHS.includes(ctx.path)) {
                throw new APIError("FORBIDDEN", {
                    message: ctx.path === "/sign-up/email"
                        ? "Public sign up is disabled. Please contact your HR administrator."
                        : "This endpoint is not available. Use /api/v1/auth instead.",
                });
            }
        }),
    },

    plugins: [
        bearer(),
    ],

    session: {
        expiresIn: 60 * 60 * 24, // 1 day in seconds
        updateAge: 60 * 60 * 24, // 1 day in seconds
        cookieCache: {
            enabled: true,
            maxAge: 60 * 60 * 24, // 1 day in seconds
        }
    },

    trustedOrigins: [envVars.BETTER_AUTH_URL, envVars.FRONTEND_URL, "https://roottophrmanagement.vercel.app"],

    advanced: {
        useSecureCookies: false,
        cookies: {
            state: {
                attributes: {
                    sameSite: "none",
                    secure: true,
                    httpOnly: true,
                    path: "/",
                }
            },
            sessionToken: {
                attributes: {
                    sameSite: "none",
                    secure: true,
                    httpOnly: true,
                    path: "/",
                }
            }
        }
    }

});
