/*
 * A native addon for tools/node-programs/addon.js: a little of each part of
 * Node-API. The few declarations it uses are here, and it is linked with
 * nothing, so that one file loads into glibc's node and into musl's.
 *
 *   cc -shared -fPIC -O2 -nostdlib -o build/addon.node tools/native/addon.c
 */
#include <pthread.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <stdlib.h>

typedef struct env__ *napi_env;
typedef struct value__ *napi_value;
typedef struct ref__ *napi_ref;
typedef struct info__ *napi_callback_info;
typedef struct work__ *napi_async_work;
typedef struct deferred__ *napi_deferred;
typedef struct tsfn__ *napi_threadsafe_function;
typedef int napi_status;
typedef napi_value (*napi_callback)(napi_env, napi_callback_info);
typedef void (*napi_finalize)(napi_env, void *data, void *hint);
typedef struct {
  const char *utf8name;
  napi_value name;
  napi_callback method, getter, setter;
  napi_value value;
  int attributes;
  void *data;
} napi_property_descriptor;

#define AUTO_LENGTH SIZE_MAX
#define API extern napi_status
API napi_get_cb_info(napi_env, napi_callback_info, size_t *, napi_value *, napi_value *, void **);
API napi_create_double(napi_env, double, napi_value *);
API napi_get_value_double(napi_env, napi_value, double *);
API napi_create_int32(napi_env, int32_t, napi_value *);
API napi_get_value_int32(napi_env, napi_value, int32_t *);
API napi_create_string_utf8(napi_env, const char *, size_t, napi_value *);
API napi_get_value_string_utf8(napi_env, napi_value, char *, size_t, size_t *);
API napi_get_buffer_info(napi_env, napi_value, void **, size_t *);
API napi_create_external_buffer(napi_env, size_t, void *, napi_finalize, void *, napi_value *);
API napi_define_class(napi_env, const char *, size_t, napi_callback, void *, size_t, const napi_property_descriptor *, napi_value *);
API napi_define_properties(napi_env, napi_value, size_t, const napi_property_descriptor *);
API napi_wrap(napi_env, napi_value, void *, napi_finalize, void *, napi_ref *);
API napi_unwrap(napi_env, napi_value, void **);
API napi_throw_range_error(napi_env, const char *code, const char *msg);
API napi_is_exception_pending(napi_env, bool *);
API napi_get_and_clear_last_exception(napi_env, napi_value *);
API napi_get_undefined(napi_env, napi_value *);
API napi_call_function(napi_env, napi_value, napi_value, size_t, const napi_value *, napi_value *);
API napi_create_promise(napi_env, napi_deferred *, napi_value *);
API napi_resolve_deferred(napi_env, napi_deferred, napi_value);
API napi_create_async_work(napi_env, napi_value, napi_value, void (*)(napi_env, void *), void (*)(napi_env, napi_status, void *), void *, napi_async_work *);
API napi_queue_async_work(napi_env, napi_async_work);
API napi_delete_async_work(napi_env, napi_async_work);
API napi_create_threadsafe_function(napi_env, napi_value, napi_value, napi_value, size_t, size_t, void *, napi_finalize, void *,
                                    void (*)(napi_env, napi_value, void *, void *), napi_threadsafe_function *);
API napi_call_threadsafe_function(napi_threadsafe_function, void *, int);
API napi_release_threadsafe_function(napi_threadsafe_function, int);

static napi_value number(napi_env env, double d) { napi_value v; napi_create_double(env, d, &v); return v; }

/* add(a, b): numbers, or a RangeError */
static napi_value add(napi_env env, napi_callback_info info) {
  napi_value args[2];
  size_t n = 2;
  double a, b;
  napi_get_cb_info(env, info, &n, args, NULL, NULL);
  if (napi_get_value_double(env, args[0], &a) || napi_get_value_double(env, args[1], &b)) {
    napi_throw_range_error(env, "ERR_ADD", "add takes two numbers");
    return NULL;
  }
  return number(env, a + b);
}

/* reversed(string): its bytes the other way round */
static napi_value reversed(napi_env env, napi_callback_info info) {
  napi_value arg, result;
  size_t n = 1, length;
  char text[256];
  napi_get_cb_info(env, info, &n, &arg, NULL, NULL);
  napi_get_value_string_utf8(env, arg, text, sizeof text, &length);
  for (size_t i = 0; i < length / 2; i++) { char c = text[i]; text[i] = text[length - 1 - i]; text[length - 1 - i] = c; }
  napi_create_string_utf8(env, text, length, &result);
  return result;
}

/* increment(buffer): each byte, in place */
static napi_value increment(napi_env env, napi_callback_info info) {
  napi_value arg;
  size_t n = 1, length;
  uint8_t *data;
  napi_get_cb_info(env, info, &n, &arg, NULL, NULL);
  napi_get_buffer_info(env, arg, (void **)&data, &length);
  for (size_t i = 0; i < length; i++) data[i]++;
  return arg;
}

/* squares(n): a buffer of the addon's own memory */
static void freed(napi_env env, void *data, void *hint) { free(data); }
static napi_value squares(napi_env env, napi_callback_info info) {
  napi_value arg, result;
  size_t n = 1;
  int32_t count;
  napi_get_cb_info(env, info, &n, &arg, NULL, NULL);
  napi_get_value_int32(env, arg, &count);
  uint8_t *data = malloc(count);
  for (int i = 0; i < count; i++) data[i] = i * i;
  napi_create_external_buffer(env, count, data, freed, NULL, &result);
  return result;
}

/* attempt(f): what f returns, or what it throws */
static napi_value attempt(napi_env env, napi_callback_info info) {
  napi_value f, undefined, result = NULL;
  size_t n = 1;
  bool threw;
  napi_get_cb_info(env, info, &n, &f, NULL, NULL);
  napi_get_undefined(env, &undefined);
  napi_call_function(env, undefined, f, 0, NULL, &result);
  napi_is_exception_pending(env, &threw);
  if (threw) napi_get_and_clear_last_exception(env, &result);
  return result;
}

/* class Counter: a wrapped int */
static napi_value counter_new(napi_env env, napi_callback_info info) {
  napi_value arg, self;
  size_t n = 1;
  int *count = malloc(sizeof *count);
  napi_get_cb_info(env, info, &n, &arg, &self, NULL);
  napi_get_value_int32(env, arg, count);
  napi_wrap(env, self, count, freed, NULL, NULL);
  return self;
}
static int *counter_of(napi_env env, napi_callback_info info) {
  napi_value self;
  void *count;
  napi_get_cb_info(env, info, NULL, NULL, &self, NULL);
  napi_unwrap(env, self, &count);
  return count;
}
static napi_value counter_next(napi_env env, napi_callback_info info) { return number(env, ++*counter_of(env, info)); }
static napi_value counter_value(napi_env env, napi_callback_info info) { return number(env, *counter_of(env, info)); }

/* sumLater(n): a promise, kept by a thread of the pool */
struct job { napi_async_work work; napi_deferred deferred; int32_t n; double sum; };
static void job_run(napi_env env, void *data) { struct job *j = data; for (int i = 1; i <= j->n; i++) j->sum += i; }
static void job_done(napi_env env, napi_status status, void *data) {
  struct job *j = data;
  napi_resolve_deferred(env, j->deferred, number(env, j->sum));
  napi_delete_async_work(env, j->work);
  free(j);
}
static napi_value sum_later(napi_env env, napi_callback_info info) {
  napi_value arg, name, promise;
  size_t n = 1;
  struct job *j = calloc(1, sizeof *j);
  napi_get_cb_info(env, info, &n, &arg, NULL, NULL);
  napi_get_value_int32(env, arg, &j->n);
  napi_create_promise(env, &j->deferred, &promise);
  napi_create_string_utf8(env, "sum", AUTO_LENGTH, &name);
  napi_create_async_work(env, NULL, name, job_run, job_done, j, &j->work);
  napi_queue_async_work(env, j->work);
  return promise;
}

/* countOnThread(f): f(0), f(1), f(2), asked for by a thread of the addon's own */
static void *counting(void *f) {
  for (intptr_t i = 0; i < 3; i++) napi_call_threadsafe_function(f, (void *)i, 1);
  napi_release_threadsafe_function(f, 0);
  return NULL;
}
static void counted(napi_env env, napi_value f, void *context, void *data) {
  napi_value undefined, arg = number(env, (intptr_t)data);
  napi_get_undefined(env, &undefined);
  napi_call_function(env, undefined, f, 1, &arg, NULL);
}
static napi_value count_on_thread(napi_env env, napi_callback_info info) {
  napi_value f, name;
  size_t n = 1;
  napi_threadsafe_function shared;
  pthread_t thread;
  napi_get_cb_info(env, info, &n, &f, NULL, NULL);
  napi_create_string_utf8(env, "count", AUTO_LENGTH, &name);
  napi_create_threadsafe_function(env, f, NULL, name, 0, 1, NULL, NULL, NULL, counted, &shared);
  pthread_create(&thread, NULL, counting, shared);
  pthread_detach(thread);
  return NULL;
}

#define METHOD(name, f) { name, NULL, f, NULL, NULL, NULL, 1 | 2 | 4, NULL }
__attribute__((visibility("default"))) napi_value napi_register_module_v1(napi_env env, napi_value exports) {
  napi_property_descriptor members[] = { METHOD("next", counter_next), { "value", NULL, NULL, counter_value, NULL, NULL, 2, NULL } };
  napi_value counter;
  napi_define_class(env, "Counter", AUTO_LENGTH, counter_new, NULL, 2, members, &counter);
  napi_property_descriptor all[] = {
    METHOD("add", add), METHOD("reversed", reversed), METHOD("increment", increment), METHOD("squares", squares),
    METHOD("attempt", attempt), METHOD("sumLater", sum_later), METHOD("countOnThread", count_on_thread),
    { "Counter", NULL, NULL, NULL, NULL, counter, 2, NULL },
  };
  napi_define_properties(env, exports, sizeof all / sizeof *all, all);
  return exports;
}
