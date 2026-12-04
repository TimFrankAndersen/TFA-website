import { initBotId } from "botid/client/core";

// Vercel BotID: attaches a browser challenge result to newsletter signups,
// which /api/subscribe verifies with checkBotId().
initBotId({
  protect: [{ path: "/api/subscribe", method: "POST" }],
});
