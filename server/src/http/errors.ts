export type ApiErrorDetail = {
  path: string;
  message: string;
};

export type ApiErrorBody = {
  error: {
    code: string;
    message: string;
    details?: ApiErrorDetail[];
  };
};

export function errorBody(
  code: string,
  message: string,
  details?: ApiErrorDetail[],
): ApiErrorBody {
  return {
    error: details ? { code, message, details } : { code, message },
  };
}
