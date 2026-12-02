import { route } from "@app/router";

export const get = route(({ request }) => {
    return { id: 1, user: request.session.user }
})