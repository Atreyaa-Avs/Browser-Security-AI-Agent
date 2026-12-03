import crypto from 'crypto';
import { Page } from 'playwright';

export interface XSSFinding {
  type: 'XSS';
  subType: 'Reflected XSS' | 'DOM XSS';
  url: string;
  parameter?: string;
  payload: string;
  evidence: string;
  description: string;
  severity: 'High' | 'Critical';
}

export class XSSDetector {
  /**
   * Generates a unique 128-bit canary nonce eta in {0,1}^128
   */
  private static createCanaryNonce(): string {
    return `canary_${crypto.randomBytes(16).toString('hex')}`;
  }

  private static buildPayloads(nonce: string): string[] {
    return [
      `"><script>/*${nonce}*/</script>`,
      `<svg onload="console.log('${nonce}')">`,
      `"><img src=x onerror="secCheck('${nonce}')">`,
      `'"><b onmouseover="secCheck('${nonce}')">xss_proof</b>`
    ];
  }

  /**
   * Eq. (4): V_XSS = I[exists node in DOM : eta in node.innerHTML && node.isExecutable]
   * Confirms XSS only when the injected canary nonce survives inside an executable DOM node.
   */
  private static async verifyExecutableDomCanary(
    page: Page,
    nonce: string
  ): Promise<{ isExecutable: boolean; evidence?: string }> {
    return await page.evaluate((eta) => {
      // 1. Executable <script> elements containing the canary nonce
      const scripts = Array.from(document.querySelectorAll('script'));
      for (const s of scripts) {
        const content = s.innerHTML || s.textContent || '';
        if (content.includes(eta)) {
          return {
            isExecutable: true,
            evidence: `Executable <script> node in DOM contains nonce "${eta}"`
          };
        }
      }

      // 2. Elements with inline executable on* event handlers or javascript: URIs containing the canary nonce
      const all = Array.from(document.querySelectorAll('*'));
      for (const el of all) {
        for (let i = 0; i < el.attributes.length; i++) {
          const attr = el.attributes[i];
          const name = attr.name.toLowerCase();
          const val = attr.value || '';
          if (name.startsWith('on') && val.includes(eta)) {
            return {
              isExecutable: true,
              evidence: `Executable event attribute ${attr.name} on <${el.tagName.toLowerCase()}> contains nonce "${eta}"`
            };
          }
          if ((name === 'href' || name === 'src') && /^\s*javascript:/i.test(val) && val.includes(eta)) {
            return {
              isExecutable: true,
              evidence: `Executable javascript: URI in ${attr.name} on <${el.tagName.toLowerCase()}> contains nonce "${eta}"`
            };
          }
        }
      }

      return { isExecutable: false };
    }, nonce);
  }

  /**
   * Tests URL query parameters for unescaped executable reflection (Eq. 4)
   */
  public static async testUrlParameters(page: Page, targetUrl: string): Promise<XSSFinding[]> {
    const findings: XSSFinding[] = [];
    try {
      const parsed = new URL(targetUrl);
      const params = Array.from(parsed.searchParams.keys());

      for (const param of params) {
        const nonce = XSSDetector.createCanaryNonce();
        const testPayload = XSSDetector.buildPayloads(nonce)[0];
        const testUrl = new URL(targetUrl);
        testUrl.searchParams.set(param, testPayload);

        const res = await page.goto(testUrl.toString(), { waitUntil: 'domcontentloaded', timeout: 10000 }).catch(() => null);
        if (!res) continue;

        const verification = await XSSDetector.verifyExecutableDomCanary(page, nonce).catch(
          (): { isExecutable: boolean; evidence?: string } => ({ isExecutable: false })
        );
        if (verification.isExecutable) {
          findings.push({
            type: 'XSS',
            subType: 'Reflected XSS',
            url: testUrl.toString(),
            parameter: param,
            payload: testPayload,
            evidence: verification.evidence || `Parameter "${param}" reflected executable script node with nonce ${nonce}`,
            description: `Reflected Cross-Site Scripting (XSS) confirmed in parameter "${param}" via executable DOM node verification (Eq. 4).`,
            severity: 'High'
          });
        }
      }
    } catch {}
    return findings;
  }

  /**
   * Checks for DOM XSS sinks and insecure client-side APIs in the page
   */
  public static async checkDomSinks(page: Page, url: string): Promise<XSSFinding[]> {
    const findings: XSSFinding[] = [];
    try {
      const sinkReports = await page.evaluate(() => {
        const issues: string[] = [];
        const scripts = Array.from(document.querySelectorAll('script')).map(s => s.textContent || '');

        for (const code of scripts) {
          if (/(location\.hash|location\.search|document\.URL|document\.referrer)\s*.*?(innerHTML|outerHTML|document\.write|eval)/is.test(code)) {
            issues.push('Source (URL/hash) piped directly into dangerous sink (innerHTML/eval/document.write)');
          }
        }

        // Check if document.write or eval are referenced in inline handlers
        document.querySelectorAll('*').forEach((el) => {
          for (let i = 0; i < el.attributes.length; i++) {
            const attr = el.attributes[i];
            if (attr.name.startsWith('on') && /(eval|innerHTML)/i.test(attr.value)) {
              issues.push(`Inline event handler ${attr.name} contains dynamic code evaluation`);
            }
          }
        });

        return issues;
      });

      for (const rep of sinkReports) {
        findings.push({
          type: 'XSS',
          subType: 'DOM XSS',
          url,
          payload: 'DOM source-to-sink flow',
          evidence: rep,
          description: 'Client-side JavaScript passes untrusted browser sources into dangerous DOM sinks without sanitization.',
          severity: 'High'
        });
      }
    } catch {}
    return findings;
  }
}

