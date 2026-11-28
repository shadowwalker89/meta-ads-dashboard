"use client";

import { useActionState } from "react";
import { Button } from "@/components/ui/button";
import { signInWithPassword, type SignInResult } from "./actions";

const INITIAL_STATE: SignInResult = undefined;

export function SupabaseLoginForm() {
  const [state, action, pending] = useActionState(
    signInWithPassword,
    INITIAL_STATE
  );

  return (
    <form action={action} className="space-y-(--s-4) text-start">
      <div className="space-y-(--s-2)">
        <label htmlFor="email" className="text-t-1 font-medium">
          ایمیل
        </label>
        <input
          id="email"
          name="email"
          type="email"
          autoComplete="email"
          required
          className="border-input bg-background ring-offset-background placeholder:text-muted-foreground focus-visible:ring-ring flex h-10 w-full rounded-md border px-(--s-3) py-(--s-2) text-t-1 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-offset-2"
        />
      </div>
      <div className="space-y-(--s-2)">
        <label htmlFor="password" className="text-t-1 font-medium">
          رمز عبور
        </label>
        <input
          id="password"
          name="password"
          type="password"
          autoComplete="current-password"
          required
          className="border-input bg-background ring-offset-background placeholder:text-muted-foreground focus-visible:ring-ring flex h-10 w-full rounded-md border px-(--s-3) py-(--s-2) text-t-1 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-offset-2"
        />
      </div>
      {state?.error && (
        <p role="alert" className="text-t-1 text-destructive">
          {state.error}
        </p>
      )}
      <Button type="submit" className="w-full" disabled={pending}>
        {pending ? "در حال ورود..." : "ورود"}
      </Button>
    </form>
  );
}
