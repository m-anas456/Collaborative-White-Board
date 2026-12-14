import { io } from "socket.io-client";

const url = process.env.NEXT_PUBLIC_BACKEND_URL ??
    (typeof window !== "undefined" && ["localhost", "127.0.0.1"].includes(window.location.hostname) ? "http://localhost:3001" : undefined);

export const socket = io(url, { autoConnect: false });
