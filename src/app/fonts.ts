import localFont from "next/font/local";

export const notoSansJP = localFont({
  src: [
    { path: "../fonts/NotoSansJP-Quotation-Regular.ttf", weight: "400", style: "normal" },
    { path: "../fonts/NotoSansJP-Quotation-Bold.ttf", weight: "700", style: "normal" },
  ],
  style: "normal",
  display: "swap",
  variable: "--font-noto-sans-jp",
  preload: true,
});

export const notoSansMono = localFont({
  src: "../fonts/NotoSansMono-Variable.ttf",
  weight: "100 900",
  style: "normal",
  display: "swap",
  variable: "--font-noto-sans-mono",
  preload: false,
});
