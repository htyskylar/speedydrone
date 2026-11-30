/** @jsxImportSource hono/jsx */
import type { App } from '../http.ts';
import { Layout, Forbidden } from '../ui/layout.tsx';
import { allowed } from '../http.ts';

export function register(app: App) {
  app.get('/purchasing', (c) => {
    const user = c.get('user');
    if (!allowed(c, 'purchasing')) return c.html(<Forbidden user={user} module="purchasing" />, 403);
    return c.html(
      <Layout title="Purchasing & Receiving" user={user} active="purchasing" flash={c.get('flash')}>
        <div class="card empty">Being built.</div>
      </Layout>,
    );
  });
}
