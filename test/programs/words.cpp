// A map, strings, iostreams and an exception.
#include <iostream>
#include <map>
#include <stdexcept>
#include <string>

int main() {
  std::map<std::string, int> words;
  for (auto w : {"b", "a", "b"}) words[w]++;
  for (auto &[w, n] : words) std::cout << w << n << ' ';
  try { throw std::runtime_error("caught"); } catch (std::exception &e) { std::cout << e.what() << '\n'; }
}
