import type { Metadata } from "next";
import { Vazirmatn, Geist } from "next/font/google";
import { ThemeProvider } from "@/components/theme-provider";
import "./globals.css";
import { cn } from "@/lib/utils";
import { getDashboardLanguage } from "@/lib/i18n/language";

const geist = Geist({subsets:['latin'],variable:'--font-geist-sans'});

const vazirmatn = Vazirmatn({
  subsets: ["arabic"],
  variable: "--font-vazirmatn",
});

export const metadata: Metadata = {
  title: "پنل گزارش‌دهی متا ادز",
  description: "داشبورد لحظه‌ای کمپین‌های تبلیغاتی",
};

export default async function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  // Direction and language are resolved ONCE, on the server, from the
  // `dashboard-lang` cookie, and applied to <html>.
  //
  // This must live on the document root rather than on an inner wrapper:
  // Radix portals (Tooltip, Sheet, DropdownMenu, …) render into
  // document.body, i.e. OUTSIDE any inner wrapper. With the attributes on
  // an inner div, every popover and drawer kept `dir="rtl"` even in
  // English mode. <html> is the single source of direction truth.
  const lang = await getDashboardLanguage();
  const dir = lang === "fa" ? "rtl" : "ltr";

  return (
    <html
      lang={lang}
      dir={dir}
      suppressHydrationWarning
      className={cn("font-sans", geist.variable, vazirmatn.variable)}
    >
      <body className="font-sans antialiased">
        <ThemeProvider
          attribute="class"
          defaultTheme="system"
          enableSystem
          disableTransitionOnChange
        >
          {children}
        </ThemeProvider>
      </body>
    </html>
  );
}
