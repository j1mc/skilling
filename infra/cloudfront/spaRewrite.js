function handler(event) {
  var request = event.request;
  var method = request.method;

  if (method !== "GET" && method !== "HEAD") {
    return request;
  }

  var uri = request.uri || "/";
  if (
    uri === "/api" ||
    uri.indexOf("/api/") === 0 ||
    uri.indexOf("/assets/") === 0
  ) {
    return request;
  }

  var lastSlash = uri.lastIndexOf("/");
  var lastSegment = lastSlash >= 0 ? uri.substring(lastSlash + 1) : uri;
  if (lastSegment.indexOf(".") !== -1) {
    return request;
  }

  request.uri = "/index.html";
  return request;
}
