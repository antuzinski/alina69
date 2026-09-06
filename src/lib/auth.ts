import { supabase } from './supabase';
export interface AuthResponse { success: boolean; error?: string; }
export async function login(password: string): Promise<AuthResponse> {
 const { error } = await supabase.auth.signInWithPassword({ password });
 return error ? { success: false, error: error.message } : { success: true };
}
export async function logout(): Promise<void> {
 await supabase.auth.signOut(); window.location.replace('/login');
}
export async function isAuthenticated(): Promise<boolean> {
 try { const { data } = await supabase.auth.getSession(); return !!data.session; } catch { return false; }
}
export function requireAuth(): void { /* ProtectedRoute checks the server session. */ }
