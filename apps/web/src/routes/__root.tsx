import { HeadContent, Link, Scripts, createRootRoute } from "@tanstack/react-router";
import appCss from "../styles.css?url";

export const Route = createRootRoute({
  head: () => ({
    meta: [
      { charSet: "utf-8" },
      { name: "viewport", content: "width=device-width, initial-scale=1" },
      { title: "BuiltNetwork RMM" },
      {
        name: "description",
        content: "BuiltNetwork RMM — realtime Windows PowerShell and software lifecycle management.",
      },
    ],
    links: [
      { rel: "stylesheet", href: appCss },
      { rel: "icon", type: "image/svg+xml", href: "/favicon.svg" },
    ],
  }),
  shellComponent: RootDocument,
  notFoundComponent: NotFound,
});

function RootDocument({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <head>
        <HeadContent />
      </head>
      <body className="min-h-screen antialiased">
        {children}
        <Scripts />
      </body>
    </html>
  );
}

function NotFound() {
  return (
    <main className="grid min-h-screen place-items-center px-6">
      <div className="panel max-w-md p-8 text-center">
        <p className="text-[11px] font-bold uppercase tracking-[0.22em] text-brand-300">404</p>
        <h1 className="mt-2 text-2xl font-semibold text-mist-100">That page doesn&apos;t exist</h1>
        <p className="mt-2 text-sm text-mist-500">The device or page may have been removed.</p>
        <Link to="/" className="btn btn-primary mt-6">
          Back to console
        </Link>
      </div>
    </main>
  );
}
