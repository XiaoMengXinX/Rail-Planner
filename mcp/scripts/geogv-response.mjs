export function decode(value) {
  if (typeof value !== 'string') return value;
  const length = value.charCodeAt(0), key = value.slice(1, 1 + length), body = value.slice(1 + length);
  let text = '';
  for (let index = 0; index < body.length; index++) {
    text += String.fromCharCode(body.charCodeAt(index) - key.charCodeAt(index % key.length));
  }
  return JSON.parse(text);
}
