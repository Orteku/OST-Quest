// Tickets del modo desafío: uno al día por entrar en la web y otro por hacer pleno en la quest del día.
// Los da la función gauntlet_sync_tickets de Supabase (auth/supabase-schema.sql), que no los repite.

const TICKET_CAP = 7;   // máximo que se puede tener: una semana

// Día de juego (cambia a las 03:00 UTC), como en routes/scores.js
export const gameDay = (offset = 0) => new Date(Date.now() - 3 * 3_600_000 + offset * 86_400_000).toISOString().slice(0, 10);

// Da los que falten y devuelve cuántos tiene. null si el modo no está abierto para esa cuenta (en pruebas: solo GM)
export async function syncTickets(db, user) {
  if (user?.is_gm !== true) return null;
  // Que fallen los tickets no debe impedir entrar en la cuenta
  return db.syncTickets(user.id, gameDay(), TICKET_CAP).catch(e => { console.error('tickets:', e.message); return null; });
}
