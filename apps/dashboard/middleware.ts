import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import { resolveAuthProviderName } from "@/lib/auth/config";
import { updateSupabaseSession } from "@/lib/auth/supabase-middleware";

export function middleware(request: NextRequest) {
  // resolveAuthProviderName is a pure function on process.env (Edge
  // runtime supports process.env). An unparseable/unknown config fails
  // open at the edge on purpose: the real boundary is access.ts, which
  // fails closed — no mock cookie and no Supabase session means
  // unauthenticated, redirect to /login, deny.
  let provider: "mock" | "supabase";
  try {
    provider = resolveAuthProviderName(process.env);
  } catch {
    return NextResponse.next();
  }

  // Mock provider: no middleware work. Role and client rights are resolved
  // from the User row by access.ts, and the session by getCurrentUser(), on
  // every request; the dashboard layout redirect is the unauthenticated
  // boundary. The mock cookie is read by lib/mock-auth.ts on the server,
  // not here.
  if (provider === "mock") {
    return NextResponse.next();
  }

  if (!process.env.SUPABASE_URL || !process.env.SUPABASE_ANON_KEY) {
    return NextResponse.next();
  }

  return updateSupabaseSession(request);
}

export const config = {
  matcher: ["/dashboard/:path*"],
};