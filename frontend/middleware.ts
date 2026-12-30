// Vercel Routing Middleware. `npm run build` generates the bundled renderer.
import handleSharePage from "./ssr/share-page.generated.js";

export const config = { matcher: "/p/:id", runtime: "nodejs" };

export default function middleware(request: Request): Promise<Response | undefined> {
  return handleSharePage(request);
}
