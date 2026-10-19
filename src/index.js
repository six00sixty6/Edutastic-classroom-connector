// Google Classroom connector for Claude, deployed to Vercel as an Express app.
// Add <BASE_URL>/mcp in claude.ai → Settings → Connectors → Add custom connector.
import express from 'express';
import { requireBearerAuth } from '@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js';
import { getOAuthProtectedResourceMetadataUrl, mcpAuthRouter } from '@modelcontextprotocol/sdk/server/auth/router.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { config } from './config.js';
import { googleCallbackPath } from './google.js';
import { googleCallback, provider } from './oauth.js';
import { plansRouter } from './plans.js';
import { createServer } from './tools/index.js';

const { baseUrl } = config();
const mcpUrl = new URL('/mcp', baseUrl);

const app = express();
app.set('trust proxy', 1);

app.use(
  mcpAuthRouter({
    provider,
    issuerUrl: new URL(baseUrl),
    resourceServerUrl: mcpUrl,
    resourceName: 'Google Classroom',
    clientRegistrationOptions: { clientIdGeneration: false, clientSecretExpirySeconds: 0 },
  }),
);

app.get(googleCallbackPath, googleCallback);
app.use('/plans', plansRouter);

app.get('/', (_req, res) => {
  res.type('text').send(`Google Classroom connector for Claude.\nConnector URL: ${mcpUrl.href}\n`);
});

app.post(
  '/mcp',
  requireBearerAuth({ verifier: provider, resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(mcpUrl) }),
  express.json({ limit: '4mb' }),
  async (req, res) => {
    // Stateless: a fresh server per request, so any function instance can answer.
    const server = createServer();
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on('close', () => {
      transport.close();
      server.close();
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (error) {
      console.error('MCP request failed', error);
      if (!res.headersSent) {
        res.status(500).json({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal server error' }, id: null });
      }
    }
  },
);

app.all('/mcp', (_req, res) => {
  res.status(405).set('Allow', 'POST').json({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed.' }, id: null });
});

export default app;
