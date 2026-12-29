/*
 * GET /.well-known/apple-app-site-association
 *
 * Apple reads this file to learn that the Domelight app may open our invite
 * links ("Universal Links"): tapping one in Messages or Mail then opens the app
 * instead of Safari. The app side is the Associated Domains entitlement in
 * garage-mobile (apps/ios/project.yml).
 *
 * A route rather than a file in public/, because Apple wants it served as JSON
 * and the file name has no extension for a static server to go by. It must
 * answer 200 with no redirect, so src/proxy.ts skips /.well-known/.
 *
 * Only invite links are listed. Everything else (password resets, email
 * verification, the garage itself) keeps opening in the browser.
 */
export const dynamic = "force-static";

export function GET(): Response {
  return Response.json({
    applinks: {
      details: [
        {
          // <Apple team ID>.<bundle ID>. Neither is secret.
          appIDs: ["HFAWAP3F3Z.com.obedworks.domelight"],
          // "?*" means "at least one character", so a link with no token
          // stays on the web page, which explains what's wrong.
          components: [{ "/": "/invite", "?": { token: "?*" } }],
        },
      ],
    },
  });
}
