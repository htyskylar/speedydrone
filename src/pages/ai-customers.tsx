/** @jsxImportSource hono/jsx */
import type { App } from '../http.ts';
import { Layout, Forbidden } from '../ui/layout.tsx';
import { allowed } from '../http.ts';

export function register(app: App) {
  app.get('/ai/customers', (c) => {
    const user = c.get('user');
    if (!allowed(c, 'analysis')) return c.html(<Forbidden user={user} module="analysis" />, 403);
    return c.html(
      <Layout title="Customer Analysis" user={user} active="analysis" flash={c.get('flash')}>
        <div class="card empty">Being built.</div>
      </Layout>,
    );
  });
}
