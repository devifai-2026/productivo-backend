// Shared Socket.io accessor so any module can emit without importing server.js
// (which would create a cycle). server.js calls setIo(io) once after startup.
//
// Org-scoped events go to a room keyed by organizationId. Platform-wide admin
// dashboards (super-admin / data-usage) listen on a single global 'admin' room.

let _io = null;

export const setIo = (io) => { _io = io; };
export const getIo = () => _io;

export const ADMIN_ROOM = 'admin';

// Emit to a specific org room.
export function emitToOrg(orgId, event, payload) {
  if (_io && orgId) _io.to(String(orgId)).emit(event, payload);
}

// Emit to the platform-wide admin room (product-owner dashboards).
export function emitAdmin(event, payload) {
  if (_io) _io.to(ADMIN_ROOM).emit(event, payload);
}
