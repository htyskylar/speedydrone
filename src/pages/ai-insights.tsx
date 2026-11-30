/** @jsxImportSource hono/jsx */
import type { App } from '../http.ts';
import { Layout, Forbidden } from '../ui/layout.tsx';
import { allowed } from '../http.ts';

export function register(app: App) {
  app.get('/ai/insights', (c) => {
    const user = c.get('user');
    if (!allowed(c, 'insights')) return c.html(<Forbidden user={user} module="insights" />, 403);
    return c.html(
      <Layout title="AI Insights" user={user} active="insights" flash={c.get('flash')}>
        <div class="card empty">Being built.</div>
      </Layout>,
    );
  });
}
