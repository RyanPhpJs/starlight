import { Response , Request} from "express";
import { object, output, string, success, ZodObject, ZodType } from "zod";
import * as zod from "./zod"
import parseJsonBody, { BodyParserError } from "./bodyparser";

class SSEModule {
    private res: Response
    private closeEvents: (() => any)[]
    constructor(res: Response){
        this.closeEvents = [];
        this.res = res;
        this.res.setHeader('Content-Type', 'text/event-stream');
        this.res.setHeader('Cache-Control', 'no-cache');
        this.res.setHeader('Connection', 'keep-alive');
        this.res.setHeader('X-Accel-Buffering', 'no');

        this.res.flushHeaders();

        this.res.req.on('close', () => {
            this.exit();
            for(const i of this.closeEvents) i();
        });
    }

    emit(ev: string, data: any) {
        this.res.write(`event: ${ev}\ndata: ${data}\n\n`)
        return this;
    }

    exit(){
        this.res.end();
    }

    onClose(fn: () => any) {
        this.closeEvents.push(fn);
        return this;
    }
}

type RouteFn<Body extends {[k: string]: ZodType } = {}, Params extends readonly string[] = []> = (req: {
    body: Body extends undefined ? {} : output<ZodObject<Body>>,
    params: Params extends undefined ? {} : Record<Params[number], string>
    header(name: string): string | undefined,
    sse(): SSEModule,
    request: Request,
    success(data: any, status: number) : any
    error(data: any, status: number) : any
}) => any;

export function route<K extends {[k: string]: ZodType } = {}, const P extends readonly string[] = []>(schema: {
    body?: K,
    params?: P,
    limit?: number
} | RouteFn<{}, []>, fn?: RouteFn<K, P>){
    const [options, callback] = [
        typeof schema === "function" ? {} : schema,
        typeof fn === "function" ? fn : schema as RouteFn<{}, []>
    ]
    const zodSchema = object(Object.keys(options.body as any || {}).length > 0 ? options.body : {})
    return async (req: Request, res: Response) => {
        let rawInput: unknown;
        try {
            rawInput = ["GET", "HEAD"].includes(req.method)
                ? req.query
                : await parseJsonBody(req, options.limit || 5);
        } catch (err: any) {
            const status = err instanceof BodyParserError ? err.status : 400;
            return res.status(status).send({ ok: false, authenticated: true, error: err?.message || "Erro ao ler body" });
        }

        const result = await zodSchema.safeParseAsync(rawInput);
        if(!result.success) {
            return res.status(400).send({ ok: false, authenticated: true, error: result.error.message });
        }
        let isResponded = false;
        const reqObj = {
            body: result.data,
            params: req.params,
            request: req,
            header(name: string) { return req.header(name) },
            sse() { isResponded = true; return new SSEModule(res); },
            success(data: any, status : number = 200) {
                isResponded = true;
                return res.status(status).send({ ok: true, authenticated: true, data: data });
            },
            error(status: number, message: string) {
                isResponded = true;
                return res.status(status).send({ ok: false, authenticated: true, error: message });
            },
        };

        try {
            // @ts-ignore
            const response = await callback(reqObj);
            if(!isResponded){
                return res.send({ ok: true,authenticated: true, data: response });
            }
        } catch (err: any) {
            if(!isResponded){
                if(err instanceof RouteError){
                    return res.status(err.status).send({ ok: false, authenticated: true, error: err.message || "uknown error" });
                } else {
                    res.status(500).send({ ok: false, authenticated: true, error: err?.message || "uknown error" });
                    console.error(err);
                    return;
                }
                
            } else {
                console.error(err);
            }
            
        }
    }

}

export class RouteError extends Error {
    readonly status: number;
    constructor(statusResponse: number, errorMessage: string){
        super(errorMessage);
        this.status = statusResponse;
    }
}



export const z = zod;