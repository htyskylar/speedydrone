/** @jsxImportSource hono/jsx */
import type { App } from '../http.ts';
import { Layout, Forbidden } from '../ui/layout.tsx';
import { allowed } from '../http.ts';

export function register(app: App) {
  app.get('/growth', (c) => {
    const user = c.get('user');
    if (!allowed(c, 'growth')) return c.html(<Forbidden user={user} module="growth" />, 403);
    return c.html(
      <Layout title="Growth Results" user={user} active="growth" flash={c.get('flash')}>
        <div class="card empty">Being built.</div>
      </Layout>,
    );
  });
}
