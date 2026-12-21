import type { Metadata, Viewport } from "next";
import Script from "next/script";

import { version as appVersion } from "../../package.json";
import "./globals.css";

// Obed Works feedback key. Not a secret: it ships in page source and can
// only file reports into this repo's REPORTS.md.
const FEEDBACK_APP_KEY = "ofk_da19fba71ad78127c0a3799b858d444413b0516da63f09f0";

// Metadata is rendered into the <head> on every page.
// title.template lets sub-pages set just their portion, e.g. "Fuel · Domelight".
export const metadata: Metadata = {
  title: {
    default: "Domelight",
    template: "%s · Domelight",
  },
  description:
    "Track fuel, service and reminders for every car in your household.",
  // PWA bits — full-bleed on iPhone "Add to Home Screen"
  appleWebApp: {
    capable: true,
    statusBarStyle: "black-translucent",
    title: "Domelight",
  },
  // iOS uses apple-touch-icon (180x180) for the home-screen icon.
  // The manifest at /manifest.webmanifest covers Android/Chrome.
  icons: {
    // Standard browser favicon — points at the smaller PWA icon so we
    // don't ship a separate file just for tab favicons.
    icon: [{ url: "/icons/icon-192.png", sizes: "192x192", type: "image/png" }],
    apple: "/icons/apple-touch-icon.png",
  },
};

// Viewport tag controls how iPhone Safari sizes the page.
// viewportFit=cover lets us paint into the safe-area on notched devices.
export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  maximumScale: 1,
  userScalable: false,
  viewportFit: "cover",
  themeColor: "#000000",
};

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html lang="en">
      <body className="min-h-screen bg-bg-base text-fg-primary antialiased">
        {children}
        {/* In-app feedback form. Shows a floating Feedback button on every
            page; /account also has a "Send Feedback" link that opens it. */}
        <Script
          src="https://feedback.obedworks.com/api/v1/widget.js"
          data-key={FEEDBACK_APP_KEY}
          data-version={appVersion}
          strategy="afterInteractive"
        />
      </body>
    </html>
  );
}
