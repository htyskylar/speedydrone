/** @jsxImportSource hono/jsx */
import type { App } from '../http.ts';
import { Layout, Forbidden } from '../ui/layout.tsx';
import { allowed } from '../http.ts';

export function register(app: App) {
  app.get('/access', (c) => {
    const user = c.get('user');
    if (!allowed(c, 'access')) return c.html(<Forbidden user={user} module="access" />, 403);
    return c.html(
      <Layout title="Access" user={user} active="access" flash={c.get('flash')}>
        <div class="card empty">Being built.</div>
      </Layout>,
    );
  });
}
