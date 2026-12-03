import { StagehandAgent } from '../agent/stagehandAgent';
import { ScopeValidator } from '../utils/scopeValidator';
import { PageAnalyzer, DiscoveredEndpoint, AttackSurface } from './pageAnalyzer';
import { GroqService } from '../services/groqService';

export interface CrawlEvent {
  type: 'crawling' | 'discovered' | 'analyzed' | 'form_found' | 'dedup' | 'error';
  url: string;
  message: string;
  data?: any;
}

interface FrontierItem {
  url: string;
  depth: number;
  igScore: number;
  hRoute: number;
  hForm: number;
  pVuln: number;
}

export class Crawler {
  private stagehand: StagehandAgent;
  private scope: ScopeValidator;
  private analyzer: PageAnalyzer;
  private groq?: GroqService;
  private visited: Set<string> = new Set();
  private visitedDomHashes: Set<string> = new Set();
  private visitedInputs: Set<string> = new Set();
  private queue: FrontierItem[] = [];
  private endpoints: Map<string, DiscoveredEndpoint> = new Map();
  private surfaces: AttackSurface[] = [];
  private onEvent?: (event: CrawlEvent) => void;
  private maxPages: number;
  private maxDepth: number;

  constructor(
    stagehand: StagehandAgent,
    scope: ScopeValidator,
    options?: {
      maxPages?: number;
      maxDepth?: number;
      groq?: GroqService;
      onEvent?: (event: CrawlEvent) => void;
    }
  ) {
    this.stagehand = stagehand;
    this.scope = scope;
    this.analyzer = new PageAnalyzer(scope);
    this.groq = options?.groq;
    this.maxPages = options?.maxPages ?? 12;
    this.maxDepth = options?.maxDepth ?? 3;
    this.onEvent = options?.onEvent;
  }

  private emit(event: CrawlEvent) {
    if (this.onEvent) {
      this.onEvent(event);
    }
  }

  private countUnvisitedInputs(url: string, knownParams: string[] = []): number {
    const params = new Set(knownParams);
    try {
      const parsed = new URL(url);
      for (const key of parsed.searchParams.keys()) {
        params.add(key);
      }
    } catch {}

    let count = 0;
    for (const p of params) {
      if (!this.visitedInputs.has(`${url}::${p}`)) {
        count++;
      }
    }
    return count;
  }

  private popHighestInformationGain(): FrontierItem | undefined {
    if (this.queue.length === 0) return undefined;
    // Re-evaluate H_route in case a queued URL was visited via another path, then sort descending by IG(a)
    for (const item of this.queue) {
      const ig = PageAnalyzer.computeInformationGain({
        isUnvisitedRoute: !this.visited.has(item.url),
        unvisitedInputsCount: item.hForm,
        pVuln: item.pVuln
      });
      item.igScore = ig.score;
      item.hRoute = ig.hRoute;
    }
    this.queue.sort((a, b) => b.igScore - a.igScore || a.depth - b.depth);
    return this.queue.shift();
  }

  public async start(initialUrl: string): Promise<{
    visitedUrls: string[];
    endpoints: DiscoveredEndpoint[];
    surfaces: AttackSurface[];
    domHashes: string[];
  }> {
    const startUrl = this.scope.normalize(initialUrl);
    const seedIg = PageAnalyzer.computeInformationGain({
      isUnvisitedRoute: true,
      unvisitedInputsCount: this.countUnvisitedInputs(startUrl),
      pVuln: 1.0
    });
    this.queue.push({
      url: startUrl,
      depth: 0,
      igScore: seedIg.score,
      hRoute: seedIg.hRoute,
      hForm: seedIg.hForm,
      pVuln: seedIg.pVuln
    });

    this.emit({
      type: 'crawling',
      url: startUrl,
      message: `Starting Information-Gain crawl at ${startUrl} (maxPages: ${this.maxPages}, maxDepth: ${this.maxDepth})`
    });

    while (this.queue.length > 0 && this.visited.size < this.maxPages) {
      const item = this.popHighestInformationGain()!;
      const currentUrl = item.url;
      const depth = item.depth;

      if (this.visited.has(currentUrl)) continue;
      this.visited.add(currentUrl);

      this.emit({
        type: 'crawling',
        url: currentUrl,
        message: `Visiting [Depth ${depth}, IG=${item.igScore.toFixed(2)}]: ${currentUrl}`
      });

      try {
        // Stagehand navigation
        const res = await this.stagehand.goto(currentUrl, { timeout: 15000, waitUntil: 'domcontentloaded' });

        // Stagehand extraction
        const pageData = await this.stagehand.extract(`Extract page links, forms, and inputs for ${currentUrl}`);

        // Page Analysis + Structural DOM Hash (Eq. 3)
        const analysis = this.analyzer.analyzePage(pageData, currentUrl, depth);
        const isDuplicateDomState = this.visitedDomHashes.has(analysis.domHash);
        this.visitedDomHashes.add(analysis.domHash);

        this.emit({
          type: 'analyzed',
          url: currentUrl,
          message: `Analyzed ${currentUrl} (${pageData.title || 'Untitled'}) [h=${analysis.domHash.slice(0, 10)}] - Found ${analysis.endpoints.length} links and ${analysis.surfaces.length} surfaces`,
          data: { title: pageData.title, status: res.status, domHash: analysis.domHash }
        });

        // Store surfaces & mark their inputs as visited for H_form(a)
        const endpointParamMap = new Map<string, string[]>();
        for (const surf of analysis.surfaces) {
          this.surfaces.push(surf);
          endpointParamMap.set(surf.url, surf.parameters);
          for (const param of surf.parameters) {
            this.visitedInputs.add(`${surf.url}::${param}`);
          }
          if (surf.type === 'form') {
            this.emit({
              type: 'form_found',
              url: surf.url,
              message: `Discovered form with ${surf.parameters.length} inputs on ${surf.url}`,
              data: surf
            });
          }
        }

        if (isDuplicateDomState) {
          this.emit({
            type: 'dedup',
            url: currentUrl,
            message: `Structural DOM hash h(s)=${analysis.domHash.slice(0, 10)} already explored; suppressing redundant navigation expansion.`,
            data: { domHash: analysis.domHash }
          });
        }

        // Collect new candidate endpoints for Eq. (2) Information-Gain scoring
        const newEndpoints = analysis.endpoints.filter((ep) => !this.endpoints.has(ep.url));
        const priors = newEndpoints.length > 0 && this.groq
          ? await this.groq.estimateVulnerabilityPriors(
              newEndpoints.map((ep) => ({
                url: ep.url,
                type: ep.type,
                inputs: endpointParamMap.get(ep.url)
              }))
            )
          : {};

        for (const ep of newEndpoints) {
          this.endpoints.set(ep.url, ep);

          const unvisitedInputsCount = this.countUnvisitedInputs(ep.url, endpointParamMap.get(ep.url));
          const pVuln = priors[ep.url] ?? (ep.type === 'auth' ? 0.85 : ep.type === 'api' ? 0.75 : ep.type === 'form_action' ? 0.7 : 0.3);
          const ig = PageAnalyzer.computeInformationGain({
            isUnvisitedRoute: !this.visited.has(ep.url),
            unvisitedInputsCount,
            pVuln
          });

          this.emit({
            type: 'discovered',
            url: ep.url,
            message: `Discovered endpoint: ${ep.url} (${ep.type}) [IG=${ig.score.toFixed(2)}: H_route=${ig.hRoute}, H_form=${ig.hForm}, P_vuln=${ig.pVuln}]`,
            data: { ...ep, ig }
          });

          const shouldQueue =
            !this.visited.has(ep.url) &&
            ep.depth <= this.maxDepth &&
            (!isDuplicateDomState || unvisitedInputsCount > 0 || ep.type !== 'navigation');

          if (shouldQueue && !this.queue.some((q) => q.url === ep.url)) {
            this.queue.push({
              url: ep.url,
              depth: ep.depth,
              igScore: ig.score,
              hRoute: ig.hRoute,
              hForm: ig.hForm,
              pVuln: ig.pVuln
            });
          }
        }
      } catch (err: any) {
        this.emit({
          type: 'error',
          url: currentUrl,
          message: `Failed to crawl ${currentUrl}: ${err.message}`
        });
      }
    }

    return {
      visitedUrls: Array.from(this.visited),
      endpoints: Array.from(this.endpoints.values()),
      surfaces: this.surfaces,
      domHashes: Array.from(this.visitedDomHashes)
    };
  }
}

