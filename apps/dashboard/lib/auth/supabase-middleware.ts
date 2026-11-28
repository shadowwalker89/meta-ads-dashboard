import { createServerClient, type CookieOptions } from "@supabase/ssr";
import type { NextRequest } from "next/server";
import { NextResponse } from "next/server";

export async function updateSupabaseSession(
  request: NextRequest
): Promise<NextResponse> {
  let response = NextResponse.next({ request });

  const supabase = createServerClient(
    process.env.SUPABASE_URL!,
    process.env.SUPABASE_ANON_KEY!,
    {
      cookies: {
        getAll() {
          return request.cookies.getAll();
        },
        setAll(cookiesToSet: Array<{ name: string; value: string; options: CookieOptions }>) {
          for (const { name, value } of cookiesToSet) {
            request.cookies.set(name, value);
          }
          response = NextResponse.next({ request });
          for (const { name, value, options } of cookiesToSet) {
            response.cookies.set(name, value, options);
          }
        },
      },
    }
  );

  // The session refresh above is the only job of this middleware. An
  // unauthenticated request is not redirected here: the Next.js middleware
  // runtime requires an absolute URL for redirect responses, so a relative
  // Location throws ("Invalid URL") and an absolute one built from
  // request.url leaks the internal bind origin (localhost:3000). The
  // dashboard App Router layout performs the redirect instead, and that
  // relative redirect resolves against the public origin in the browser.
  await supabase.auth.getUser();

  return response;
}
