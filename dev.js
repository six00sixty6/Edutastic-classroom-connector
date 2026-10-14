// Local server: npm run dev (reads .env).
import app from './src/index.js';

const port = Number(process.env.PORT ?? 3000);
app.listen(port, () => console.log(`Listening on http://localhost:${port}`));
