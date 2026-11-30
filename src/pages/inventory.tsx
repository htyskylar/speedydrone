/** @jsxImportSource hono/jsx */
import type { App } from '../http.ts';
import { Layout, Forbidden } from '../ui/layout.tsx';
import { allowed } from '../http.ts';

export function register(app: App) {
  app.get('/inventory', (c) => {
    const user = c.get('user');
    if (!allowed(c, 'inventory')) return c.html(<Forbidden user={user} module="inventory" />, 403);
    return c.html(
      <Layout title="Inventory & Catalogue" user={user} active="inventory" flash={c.get('flash')}>
        <div class="card empty">Being built.</div>
      </Layout>,
    );
  });
}
