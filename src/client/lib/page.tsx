import React, { ReactNode, useState, ReactElement } from "react";
import { useAsync } from "./async";

const routeToRegex = (path: string) => {
    return new RegExp(`^${
        path.replace(/([.+^=!${}()|[\]/\\])/g, `\\$1`)
            .replace(/\:([^a-zA-Z0-9_\-\.]+\?)/gi, "([^\\\/]*)")
            .replace(/\:([^a-zA-Z0-9_\-\.]+)/gi, "([^\\\/]+)")
    }\\/?$`, 'i')
}

export function PageItem({ url, loader, element: El } : { url: string, loader: any, element: () => ReactElement }) {
    const [loading, setLoading] = useState(true);
    const route = routeToRegex(url);
    console.log({ url, route })
    if(route.test(location.pathname)){
        console.log("Passed");
        return <El />;
    }
    return undefined;
}

function LoadingPage() {
    return <div className="loading-container">
        <div className="loader"></div>
    </div>
}

function LoadPage({ fn, params }: { fn: (params: any) => any, params: any }) {
    const { data, isPending, error } = useAsync({
        promiseFn: async () => {
            return await fn(params)
        }
    });
    if(isPending) return <LoadingPage />
    if(typeof data === 'function'){
        const Data = data;
        return <Data />
    }
    return <p>{data}</p>

}

export function navigate(path: string): void {
    if (window.location.pathname === path) return;
    if (window.history && window.history.pushState) {
        window.history.pushState({}, "", path);
    }
    try {
        window.dispatchEvent(new PopStateEvent("popstate"));
    } catch {
        var ev = document.createEvent("Event");
        ev.initEvent("popstate", true, true);
        window.dispatchEvent(ev);
    }
}

export function Page<Url extends string>({ url, route }: { url: Url, route: (params: ExtractRouteParams<Url>) => any}) {
    
    const { regex, getParams } = createRouteMatcher(url);
    if(regex.test(location.pathname)){
        return <LoadPage key={location.pathname} fn={route} params={getParams(location.pathname)} />
    }
    return null;
}
interface PageProps {
    url: string
    route: (params: any) => any
}

export function Switch({
    children
} : { children: ReactNode }) {
    const currentPath = location.pathname
    const matchedChild = React.Children.toArray(children).find((child) => {
        if(!React.isValidElement<PageProps>(child)) return false;
        const { url } = child.props;
        if(!url) return false;
        const { regex } = createRouteMatcher(url);
        return regex.test(currentPath)
    });

    return matchedChild ?? null;
}

// Extrai os nomes dos parâmetros da string da rota recursivamente
type ExtractRouteParams<T extends string> =
  T extends `${string}:${infer Param}/${infer Rest}`
    ? { [K in Param | keyof ExtractRouteParams<Rest>]: string }
    : T extends `${string}:${infer Param}`
      ? { [K in Param]: string }
      : {};

function createRouteMatcher<T extends string>(route: T) {
  const escapedRoute = route.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
  const pattern = escapedRoute.replace(/:([a-zA-Z0-9_]+)/g, '(?<$1>[^/]+)')
    .replace(/\*([a-zA-Z0-9_]+)/g, '(?<$1>.+)');
  const regex = new RegExp(`^${pattern}/?$`);

  function getParams(path: string): ExtractRouteParams<T> | null {
    const cleanPath = path.split('?')[0];
    const match = cleanPath.match(regex);

    if (!match) return null;

    const params: Record<string, string> = {};
    for (const [key, value] of Object.entries(match.groups || {})) {
      params[key] = decodeURIComponent(value);
    }

    return params as ExtractRouteParams<T>;
  }

  return { regex, getParams };
}