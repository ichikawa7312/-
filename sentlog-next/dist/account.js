import { createClient } from './supabase-client.js';
import { apiUrl, publicKey } from './config.js';

export const client = createClient(apiUrl, publicKey, {auth:{
  storageKey:'arukulog-auth-v1', flowType:'pkce'
}});
export const auth = client.auth;

// A data operation keeps the same owner and token even if another tab signs out.
export async function apiFor(owner) {
  const {data,error} = await auth.getSession();
  if (error) throw error;
  if (!owner || data.session?.user.id !== owner) throw new Error('同期するアカウントでログインしてください。');
  const accessToken = data.session.access_token;
  return createClient(apiUrl, publicKey, {accessToken:async () => accessToken});
}
