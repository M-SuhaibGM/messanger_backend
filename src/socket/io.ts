import type { Server } from 'socket.io';

/**
 * Holder for the Socket.IO server so REST routes and services can broadcast
 * without importing the server bootstrap (avoids circular imports).
 *
 * Rooms:  user:<userId>  every socket of one user
 *         conv:<convId>  every member of a conversation (joined on connect / on creation)
 */
let io: Server | null = null;

export const setIO = (server: Server) => {
  io = server;
};
export const getIO = () => {
  if (!io) throw new Error('Socket.IO not initialised');
  return io;
};

export const userRoom = (userId: string) => `user:${userId}`;
export const convRoom = (conversationId: string) => `conv:${conversationId}`;

export const emitToConversation = (conversationId: string, event: string, payload: unknown) =>
  getIO().to(convRoom(conversationId)).emit(event, payload);

export const emitToUsers = (userIds: string[], event: string, payload: unknown) => {
  if (!userIds.length) return;
  getIO().to(userIds.map(userRoom)).emit(event, payload);
};

/** Make every live socket of these users receive events of a (new) conversation. */
export const joinUsersToConversation = (userIds: string[], conversationId: string) => {
  if (!userIds.length) return;
  getIO().in(userIds.map(userRoom)).socketsJoin(convRoom(conversationId));
};

/** Stop live sockets of these users from receiving events of a conversation (they left or were removed). */
export const leaveUsersFromConversation = (userIds: string[], conversationId: string) => {
  if (!userIds.length) return;
  getIO().in(userIds.map(userRoom)).socketsLeave(convRoom(conversationId));
};

export const closeConversationRoom = (conversationId: string) =>
  getIO().in(convRoom(conversationId)).socketsLeave(convRoom(conversationId));
