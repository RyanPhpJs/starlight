import { route } from "@app/router";

export const get = route(() => {
    return { pong: true }
})