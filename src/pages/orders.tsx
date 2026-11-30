/** @jsxImportSource hono/jsx */
import type { App } from '../http.ts';
import { Layout, Forbidden } from '../ui/layout.tsx';
import { allowed } from '../http.ts';

export function register(app: App) {
  app.get('/orders', (c) => {
    const user = c.get('user');
    if (!allowed(c, 'orders')) return c.html(<Forbidden user={user} module="orders" />, 403);
    return c.html(
      <Layout title="Orders & Cash" user={user} active="orders" flash={c.get('flash')}>
        <div class="card empty">Being built.</div>
      </Layout>,
    );
  });
}
