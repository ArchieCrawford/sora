// Netlify Functions entrypoint that wraps the Express app via serverless-http.
import serverless from "serverless-http";
import { createApp } from "../../src/serverlessApp.js";

const handler = serverless(createApp(), {
  binary: ["video/*", "image/*", "application/octet-stream"],
});

export { handler };
