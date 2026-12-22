import java.util.List;
import java.util.TreeSet;
import java.util.concurrent.atomic.AtomicLong;
import java.util.stream.IntStream;

/** Java's start, a thread, collections, streams, a NullPointerException and a logarithm. */
public class Hello {
  public static void main(String[] args) throws Exception {
    AtomicLong sum = new AtomicLong();
    Thread t = new Thread(() -> sum.set(IntStream.range(0, 1000).asLongStream().sum()));
    t.start();
    t.join();
    String nothing = args.length > 99 ? "" : null;
    int caught = 0;
    try { nothing.length(); } catch (NullPointerException e) { caught++; }
    System.out.println("hello " + sum.get() + " " + new TreeSet<>(List.of("b", "a", "c")) + " " + caught + String.format(" %.4f", Math.log(10)));
  }
}
