import express from "express";
import http from "http";
import cors from "cors";
import dotenv from "dotenv";
import { Server } from "socket.io";

import { connectDB } from "./db/connect.js";
import Board from "./models/Board.js";

dotenv.config();

await connectDB();

const allowedOrigins = [
    "http://localhost:3000",
    "http://127.0.0.1:3000",
    "https://collaborative-whiteboard-zeta-nine.vercel.app",
    /^https:\/\/collaborative-whiteboard-[a-z0-9-]+\.vercel\.app$/,
];
if (process.env.NODE_ENV !== "production") {
    allowedOrigins.push(/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/);
}
if (process.env.FRONTEND_ORIGIN) allowedOrigins.push(process.env.FRONTEND_ORIGIN);

const app = express();

app.use(
    cors({
        origin: allowedOrigins,
        credentials: true,
    })
);

const server = http.createServer(app);

const io = new Server(server, {
    cors: {
        origin: allowedOrigins,
        methods: ["GET", "POST"],
        credentials: true,
    },
});

// =====================================
// HELPERS
// =====================================

function replay(eventLog) {
    const activeStrokes = new Map();

    for (const event of eventLog) {
        switch (event.type) {
            case "draw":
                activeStrokes.set(
                    event.stroke.id,
                    event.stroke
                );
                break;

            case "undo":
                activeStrokes.delete(
                    event.strokeId
                );
                break;

            case "redo":
                activeStrokes.set(
                    event.stroke.id,
                    event.stroke
                );
                break;

            case "delete":
                activeStrokes.delete(
                    event.strokeId
                );
                break;

            case "move": {
                const stroke =
                    activeStrokes.get(
                        event.strokeId
                    );

                if (stroke) {
                    activeStrokes.set(
                        event.strokeId,
                        {
                            ...stroke,
                            x: event.x,
                            y: event.y,
                        }
                    );
                }

                break;
            }

            default:
                break;
        }
    }

    return Array.from(
        activeStrokes.values()
    );
}

function broadcastUsers(roomId) {
    const room =
        io.sockets.adapter.rooms.get(roomId);

    const count = room ? room.size : 0;

    io.to(roomId).emit(
        "online-users",
        count
    );

    console.log(
        `Room ${roomId} users:`,
        count
    );
}

// =====================================
// SOCKETS
// =====================================

// Serialize each room's history reads and writes so peers observe the same order.
const pendingByRoom = new Map();

function onBoardEvent(socket, name, handle) {
    socket.on(name, (payload) => {
        const roomId = name === "join-room" ? payload : payload?.roomId;
        if (typeof roomId !== "string" || !roomId || roomId.length > 256) return;
        const previous = pendingByRoom.get(roomId) ?? Promise.resolve();
        const next = previous.then(async () => {
            if (name === "join-room" && !socket.connected) return;
            if (name !== "join-room" && socket.data.roomId !== roomId) return;
            await handle(payload);
        }).catch(error => console.error(name, error));
        pendingByRoom.set(roomId, next);
        next.finally(() => {
            if (pendingByRoom.get(roomId) === next) pendingByRoom.delete(roomId);
        });
    });
}

io.on("connection", (socket) => {
    console.log(
        "User connected:",
        socket.id
    );

    // =========================
    // JOIN ROOM
    // =========================

    onBoardEvent(socket,
        "join-room",
        async (roomId) => {
            try {
                if (socket.data.roomId && socket.data.roomId !== roomId) {
                    const previous = socket.data.roomId;
                    socket.leave(previous);
                    broadcastUsers(previous);
                }
                socket.join(roomId);

                socket.data.roomId =
                    roomId;

                const board = await Board.findOneAndUpdate(
                    { roomId }, { $setOnInsert: { roomId, eventLog: [] } },
                    { upsert: true, returnDocument: "after" }
                );

                const currentBoard =
                    replay(
                        board.eventLog
                    );

                socket.emit(
                    "board-history",
                    currentBoard
                );

                setTimeout(() => {
                    broadcastUsers(
                        roomId
                    );
                }, 50);
            } catch (err) {
                console.error(
                    "JOIN ERROR:",
                    err
                );
            }
        }
    );

    // =========================
    // DRAW
    // =========================

    onBoardEvent(socket,
        "draw",
        async ({ roomId, stroke }) => {
            if (!stroke || typeof stroke.id !== "string" || typeof stroke.userId !== "string" ||
                !["pen", "rectangle", "circle"].includes(stroke.tool) ||
                !Array.isArray(stroke.points) || !stroke.points.every(Number.isFinite) ||
                stroke.points.length < 2 || stroke.points.length % 2 ||
                (stroke.tool !== "pen" && stroke.points.length !== 4)) return;
            try {
                await Board.findOneAndUpdate(
                    { roomId },
                    {
                        $push: {
                            eventLog: {
                                type: "draw",
                                stroke,
                                userId:
                                    stroke.userId,
                            },
                        },
                    },
                    {
                        upsert: true,
                    }
                );

                socket.to(roomId).emit(
                    "draw",
                    stroke
                );
            } catch (err) {
                console.error(
                    "DRAW ERROR:",
                    err
                );
            }
        }
    );

    // =========================
    // MOVE STROKE
    // =========================

    onBoardEvent(socket,
        "move-stroke",
        async ({
            roomId,
            strokeId,
            x,
            y,
            userId,
        }) => {
            try {
                const board =
                    await Board.findOne({
                        roomId,
                    });

                if (!board) return;

                board.eventLog.push({
                    type: "move",
                    strokeId,
                    x,
                    y,
                    userId,
                });

                await board.save();

                socket.to(roomId).emit(
                    "stroke-moved",
                    {
                        strokeId,
                        x,
                        y,
                    }
                );
            } catch (err) {
                console.error(
                    "MOVE ERROR:",
                    err
                );
            }
        }
    );

    // =========================
    // MOVE GROUP
    // =========================

    onBoardEvent(socket, "move-group", async ({ roomId, strokeIds, dx, dy }) => {
        try {
            const board = await Board.findOne({ roomId });
            if (!board) return;

            const strokes = replay(board.eventLog).filter(stroke => strokeIds.includes(stroke.id));
            const moves = strokes.map(stroke => ({
                type: "move", strokeId: stroke.id, userId: stroke.userId,
                x: (stroke.x ?? 0) + dx, y: (stroke.y ?? 0) + dy,
            }));
            board.eventLog.push(...moves);
            await board.save();
            for (const move of moves) socket.to(roomId).emit("stroke-moved", move);
        } catch (err) {
            console.error("GROUP MOVE ERROR:", err);
        }
    });

    // =========================
    // UNDO
    // =========================

    onBoardEvent(socket,
        "undo-stroke",
        async ({
            roomId,
            userId,
        }) => {
            try {
                const board =
                    await Board.findOne({
                        roomId,
                    });

                if (!board) return;

                const stroke = replay(board.eventLog).findLast(s => s.userId === userId);
                if (!stroke) return;
                board.eventLog.push({ type: "undo", strokeId: stroke.id, stroke, userId });

                await board.save();

                io.to(roomId).emit(
                    "board-history",
                    replay(
                        board.eventLog
                    )
                );
            } catch (err) {
                console.error(
                    "UNDO ERROR:",
                    err
                );
            }
        }
    );

    // =========================
    // REDO
    // =========================

    onBoardEvent(socket,
        "redo-stroke",
        async ({
            roomId,
            userId,
        }) => {
            try {
                const board =
                    await Board.findOne({
                        roomId,
                    });

                if (!board) return;

                const undone = new Map();
                for (const event of board.eventLog) {
                    if (event.userId === userId && event.type === "draw") undone.clear();
                    if (event.userId === userId && event.type === "undo") undone.set(event.strokeId, event);
                    if (event.type === "redo") undone.delete(event.stroke.id);
                    if (event.type === "delete") undone.delete(event.strokeId);
                }
                const last = Array.from(undone.values()).at(-1);
                if (!last) return;
                const stroke = last.stroke ?? board.eventLog.find(e => e.stroke?.id === last.strokeId)?.stroke;
                if (!stroke) return;
                board.eventLog.push({ type: "redo", stroke, userId });

                await board.save();

                io.to(roomId).emit(
                    "board-history",
                    replay(
                        board.eventLog
                    )
                );
            } catch (err) {
                console.error(
                    "REDO ERROR:",
                    err
                );
            }
        }
    );

    // =========================
    // DELETE
    // =========================

    onBoardEvent(socket,
        "delete-stroke",
        async ({
            roomId,
            strokeId,
            userId,
        }) => {
            try {
                const board =
                    await Board.findOne({
                        roomId,
                    });

                if (!board) return;

                board.eventLog.push({
                    type: "delete",
                    strokeId,
                    userId,
                });

                await board.save();

                io.to(roomId).emit(
                    "board-history",
                    replay(
                        board.eventLog
                    )
                );
            } catch (err) {
                console.error(
                    "DELETE ERROR:",
                    err
                );
            }
        }
    );

    // =========================
    // CURSORS
    // =========================

    socket.on(
        "cursor-move",
        ({
            roomId,
            x,
            y,
            userId,
        }) => {
            if (socket.data.roomId !== roomId || typeof userId !== "string") return;
            socket.to(roomId).emit(
                "cursor-update",
                {
                    userId: socket.id,
                    x,
                    y,
                }
            );
        }
    );

    // =========================
    // DISCONNECT
    // =========================

    socket.on(
        "disconnect",
        () => {
            const roomId =
                socket.data.roomId;

            if (!roomId) return;
            socket.to(roomId).emit("cursor-left", socket.id);

            setTimeout(() => {
                broadcastUsers(
                    roomId
                );
            }, 50);

            console.log(
                "User disconnected:",
                socket.id
            );
        }
    );
});

const PORT = process.env.PORT || 4101;

server.listen(PORT, "0.0.0.0", () => {
    console.log(`Server running on port ${PORT}`);
});