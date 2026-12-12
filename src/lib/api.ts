import axios from 'axios';

// Use environment variable for the API URL if available, otherwise fallback to relative path
const API_URL = import.meta.env.VITE_API_URL || '/api';

export const API = axios.create({
  baseURL: API_URL,
});

// Add auth token if available (skip overwriting fresh retry token)
API.interceptors.request.use(async (config) => {
  if ((config as typeof config & { _retry?: boolean })._retry && config.headers?.Authorization) {
    return config;
  }
  try {
    const clerk = (window as any).Clerk;
    if (clerk?.session) {
      const token = await clerk.session.getToken();
      if (token) {
        config.headers.Authorization = `Bearer ${token}`;
      }
    }
  } catch (error) {
    console.warn('Silent error getting Clerk token:', error);
  }
  return config;
}, (error) => {
  return Promise.reject(error);
});

// Response error handler with single 401 token-refresh retry (never retry 429)
API.interceptors.response.use(
  res => res,
  async (err) => {
    const status = err?.response?.status;
    const originalRequest = err?.config as (typeof err.config & { _retry?: boolean }) | undefined;

    if (status === 429) {
      return Promise.reject(err);
    }

    if (status === 401 && originalRequest && !originalRequest._retry) {
      originalRequest._retry = true;
      try {
        const clerk = (window as any).Clerk;
        if (clerk?.session) {
          const freshToken = await clerk.session.getToken({ skipCache: true });
          if (freshToken) {
            originalRequest.headers = originalRequest.headers || {};
            originalRequest.headers.Authorization = `Bearer ${freshToken}`;
            return API(originalRequest);
          }
        }
      } catch (refreshError) {
        console.warn('Failed to refresh Clerk token after 401:', refreshError);
      }
    }

    console.error('API error:', err.message);
    return Promise.reject(err);
  }
);
