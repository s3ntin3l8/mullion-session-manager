// Read side of `show_html` (services/session-html-items.ts): what the dashboard
// lists and renders. Always JSON — the HTML rides in a string field and is
// never served as a document, so opening one of these URLs runs nothing.
// Items live on the primary, so these routes read its own disk and never
// proxy to a remote host, whichever host the session runs on.
import type { FastifyInstance } from "fastify";
import {
  getHtmlItem,
  isHtmlItemId,
  listHtmlItems,
  summarizeHtmlItems,
} from "../services/session-html-items.js";

const sessionParams = {
  type: "object",
  required: ["id"],
  properties: { id: { type: "string", pattern: "^[1-9][0-9]{0,14}$" } },
};

export async function sessionHtmlItemsRoute(app: FastifyInstance) {
  app.get("/api/html-items", async () => summarizeHtmlItems(app.pty.sessionsDir));

  app.get<{ Params: { id: string } }>(
    "/api/sessions/:id/html-items",
    { schema: { params: sessionParams } },
    async (request) => listHtmlItems(app.pty.sessionsDir, request.params.id),
  );

  app.get<{ Params: { id: string; itemId: string } }>(
    "/api/sessions/:id/html-items/:itemId",
    {
      schema: {
        params: {
          ...sessionParams,
          required: ["id", "itemId"],
          properties: { ...sessionParams.properties, itemId: { type: "string" } },
        },
      },
    },
    async (request, reply) => {
      const { id, itemId } = request.params;
      if (!isHtmlItemId(itemId)) return reply.notFound();
      const item = await getHtmlItem(app.pty.sessionsDir, id, itemId);
      return item ?? reply.notFound();
    },
  );
}
