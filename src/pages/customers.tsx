/** @jsxImportSource hono/jsx */
import type { App } from '../http.ts';
import { Layout, Forbidden } from '../ui/layout.tsx';
import { allowed } from '../http.ts';

export function register(app: App) {
  app.get('/customers', (c) => {
    const user = c.get('user');
    if (!allowed(c, 'customers')) return c.html(<Forbidden user={user} module="customers" />, 403);
    return c.html(
      <Layout title="Customer 360" user={user} active="customers" flash={c.get('flash')}>
        <div class="card empty">Being built.</div>
      </Layout>,
    );
  });
}
