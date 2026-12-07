/**
 * HTTP request authentication (Supabase JWT).
 *
 * Deliberately NOT part of lib/security/auth.ts. `jose` is an ESM-only package,
 * and folding this file into auth.ts put it in the module graph of everything
 * that imports a role predicate or the user registry — including plain-Node
 * workers and Jest, which cannot transform ESM inside node_modules and failed
 * to load four suites outright. Only the upload route authenticates a request,
 * so only the upload route pays for the JWT machinery.
 *
 * The JWT proves identity (`sub`) only. Authorization (permission level, role,
 * organization) comes exclusively from the PostgreSQL `users` table. Claims in
 * `user_metadata` / `app_metadata` are never trusted: `user_metadata` is
 * end-user writable in Supabase, and a deleted registry row must deny access
 * immediately rather than fall back to a still-valid token.
 */

import type { NextRequest } from "next/server";
import { createRemoteJWKSet, jwtVerify } from "jose";

import { lookupUserById, type UserContext } from "@/lib/security/auth";

/** 500 body when the user lookup behind authentication fails unexpectedly. */
export const AUTH_LOOKUP_FAILED_MESSAGE = "קריאת פרטי האימות נכשלה.";

let cachedJwks: ReturnType<typeof createRemoteJWKSet> | null = null;
let cachedJwksUrl: string | null = null;

export class UnauthenticatedError extends Error {
  constructor(message = "חסר או לא תקין אסימון אימות.") {
    super(message);
    this.name = "UnauthenticatedError";
  }
}

type SupabaseJwtPayload = {
  sub?: string;
};

function getBearerToken(request: NextRequest): string {
  const auth = request.headers.get("authorization");
  if (!auth) {
    throw new UnauthenticatedError("חסר כותרת Authorization.");
  }

  const [scheme, token] = auth.split(" ");
  if (scheme?.toLowerCase() !== "bearer" || !token) {
    throw new UnauthenticatedError("פורמט Authorization אינו תקין.");
  }
  return token;
}

function supabaseIssuerUrl(): string {
  const url = (process.env.NEXT_PUBLIC_SUPABASE_URL ?? process.env.SUPABASE_URL)?.trim();
  if (!url) {
    throw new UnauthenticatedError("חסר SUPABASE_URL להגדרת אימות.");
  }
  return `${url.replace(/\/+$/, "")}/auth/v1`;
}

async function verifySupabaseToken(token: string) {
  const jwtSecret = process.env.SUPABASE_JWT_SECRET;
  const issuer = supabaseIssuerUrl();
  const audience = "authenticated";

  if (jwtSecret) {
    return jwtVerify(token, new TextEncoder().encode(jwtSecret), {
      issuer,
      audience,
      algorithms: ["HS256"],
    });
  }

  const jwksUrl = `${issuer}/.well-known/jwks.json`;
  if (!cachedJwks || cachedJwksUrl !== jwksUrl) {
    cachedJwks = createRemoteJWKSet(new URL(jwksUrl));
    cachedJwksUrl = jwksUrl;
  }
  const jwks = cachedJwks;
  return jwtVerify(token, jwks, { issuer, audience });
}

export async function extractUserContext(request: NextRequest): Promise<UserContext> {
  const token = getBearerToken(request);
  const verified = await verifySupabaseToken(token);
  const payload = verified.payload as SupabaseJwtPayload;
  const userId = payload.sub;
  if (!userId) {
    throw new UnauthenticatedError("אסימון Supabase אינו כולל מזהה משתמש (sub).");
  }

  const fromDb = await lookupUserById(userId);
  if (!fromDb) {
    throw new UnauthenticatedError("המשתמש אינו רשום במערכת.");
  }
  return fromDb;
}
