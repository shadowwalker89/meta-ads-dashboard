"use client";

import { Moon, Sun } from "lucide-react";
import { useTheme } from "next-themes";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";

export function ModeToggle() {
  const { setTheme } = useTheme();

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        {/* `relative` is load-bearing: the Moon is absolutely positioned so it
            can cross-fade on top of the Sun, and without a positioned ancestor
            it escapes the button entirely. */}
        <Button variant="outline" size="icon" className="relative size-(--control-h)">
          <Sun className="size-(--icon-md) scale-100 rotate-0 transition-all dark:scale-0 dark:-rotate-90" />
          <Moon className="absolute size-(--icon-md) scale-0 rotate-90 transition-all dark:scale-100 dark:rotate-0" />
          <span className="sr-only">تغییر پوسته</span>
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <DropdownMenuItem onClick={() => setTheme("light")}>روشن</DropdownMenuItem>
        <DropdownMenuItem onClick={() => setTheme("dark")}>تیره</DropdownMenuItem>
        <DropdownMenuItem onClick={() => setTheme("system")}>سیستم</DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
