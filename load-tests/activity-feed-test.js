import http from 'k6/http';
import { check, sleep } from 'k6';
import { Trend, Rate } from 'k6/metrics';

// Custom Metrics
const feedDurationTrend = new Trend('feed_response_duration_ms');
const errorRate = new Rate('feed_error_rate');

export const options = {
  stages: [
    { duration: '10s', target: 50 },  // Ramp-up to 50 VUs
    { duration: '20s', target: 200 }, // Surge to 200 concurrent VUs
    { duration: '30s', target: 200 }, // Sustain 200 VUs peak load
    { duration: '10s', target: 0 },   // Cool-down
  ],
  thresholds: {
    http_req_duration: ['p(95)<150'], // 95% of requests must complete below 150ms
    feed_error_rate: ['rate<0.01'],    // Error rate must be under 1%
  },
};

const BASE_URL = __ENV.API_URL || 'http://localhost:4000';
const DEMO_TEAM_ID = '00000000-0000-0000-0000-000000000001';

// Mock authorization token for 200 VUs
const MOCK_TOKEN = __ENV.MOCK_JWT || 'mock_bearer_token';

export default function () {
  const params = {
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${MOCK_TOKEN}`,
      'X-Request-Id': `k6-vu-${__VU}-${__ITER}`,
    },
  };

  // Request 1: Initial page fetch
  const resPage1 = http.get(`${BASE_URL}/api/teams/${DEMO_TEAM_ID}/activity?limit=20`, params);
  
  feedDurationTrend.add(resPage1.timings.duration);
  const success1 = check(resPage1, {
    'status is 200': (r) => r.status === 200,
    'has items array': (r) => {
      try {
        const body = JSON.parse(r.body);
        return Array.isArray(body.items) && body.items.length <= 20;
      } catch {
        return false;
      }
    },
  });

  errorRate.add(!success1);

  // If next cursor is present, fetch page 2
  try {
    const data = JSON.parse(resPage1.body);
    if (data.nextCursor) {
      sleep(0.5); // User reading pause
      const resPage2 = http.get(
        `${BASE_URL}/api/teams/${DEMO_TEAM_ID}/activity?cursor=${data.nextCursor}&limit=20`,
        params
      );
      feedDurationTrend.add(resPage2.timings.duration);
      check(resPage2, {
        'page 2 status is 200': (r) => r.status === 200,
      });
    }
  } catch (err) {
    // Ignore JSON parse errors in error rate tracking
  }

  sleep(1);
}
