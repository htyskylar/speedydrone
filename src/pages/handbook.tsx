/** @jsxImportSource hono/jsx */
import type { App } from '../http.ts';
import { Layout, Forbidden } from '../ui/layout.tsx';
import { allowed } from '../http.ts';

export function register(app: App) {
  app.get('/handbook', (c) => {
    const user = c.get('user');
    if (!allowed(c, 'handbook')) return c.html(<Forbidden user={user} module="handbook" />, 403);
    return c.html(
      <Layout title="Company Handbook" user={user} active="handbook" flash={c.get('flash')}>
        <div class="card empty">Being built.</div>
      </Layout>,
    );
  });
}
