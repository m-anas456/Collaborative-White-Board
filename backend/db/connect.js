import mongoose from "mongoose";

export async function connectDB() {
    try {
        await mongoose.connect(process.env.MONGODB_URI ?? process.env.MONGO_URI ?? "mongodb://127.0.0.1:27017/whiteboard");

        console.log("MongoDB connected");
    } catch (error) {
        console.error(error);
        process.exit(1);
    }
}