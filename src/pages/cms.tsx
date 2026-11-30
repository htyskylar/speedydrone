/** @jsxImportSource hono/jsx */
import type { App } from '../http.ts';
import { Layout, Forbidden } from '../ui/layout.tsx';
import { allowed } from '../http.ts';

export function register(app: App) {
  app.get('/cms', (c) => {
    const user = c.get('user');
    if (!allowed(c, 'cms')) return c.html(<Forbidden user={user} module="cms" />, 403);
    return c.html(
      <Layout title="Website CMS" user={user} active="cms" flash={c.get('flash')}>
        <div class="card empty">Being built.</div>
      </Layout>,
    );
  });
}
