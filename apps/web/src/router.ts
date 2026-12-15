import { createRouter, createWebHistory } from 'vue-router'

export const router = createRouter({
  history: createWebHistory(),
  routes: [
    {
      path: '/',
      name: 'workspace',
      component: () => import('@/features/todos/TodoWorkspaceView.vue'),
    },
    {
      path: '/auth/callback',
      name: 'auth-callback',
      component: () => import('@/features/auth/AuthCallbackView.vue'),
    },
    {
      path: '/import/microsoft',
      redirect: '/?action=microsoft-import',
    },
    {
      path: '/integrations',
      redirect: '/?action=integrations',
    },
    {
      path: '/import/microsoft/callback',
      name: 'microsoft-import-callback',
      component: () => import('@/features/microsoft-import/MicrosoftImportCallbackView.vue'),
    },
    {
      path: '/join',
      name: 'shared-join',
      component: () => import('@/features/shared/JoinSharedListView.vue'),
    },
    {
      path: '/:pathMatch(.*)*',
      redirect: '/',
    },
  ],
})
